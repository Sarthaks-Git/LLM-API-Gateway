-- Token bucket, executed ATOMICALLY inside Redis.
--
-- A bucket holds up to `capacity` tokens and refills continuously at
-- `refill_per_sec`. A request is allowed if the bucket holds at least
-- `required` tokens; then `cost` tokens are removed.
--
-- Why Lua? Read-modify-write from Node (GET, compute, SET) has a race: two
-- gateway instances can both read "1 token left" and both allow a request.
-- Redis runs a script as ONE atomic step: no other command runs in between.
--
-- KEYS[1]  bucket key (a hash with fields `tokens` and `ts`)
-- ARGV[1]  capacity        (max tokens, e.g. requests per minute)
-- ARGV[2]  refill_per_sec  (capacity / 60 for "per minute" limits)
-- ARGV[3]  required        (tokens that must be available to allow)
-- ARGV[4]  cost            (tokens to remove when allowed; may exceed what's
--                           available, letting the bucket go into DEBT, used to
--                           charge actual LLM tokens after a response)
--
-- Returns { allowed (1/0), tokens_left (floored), retry_after_ms }

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_sec = tonumber(ARGV[2])
local required = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

-- Use Redis' clock, not each app server's: servers' clocks can disagree.
local t = redis.call('TIME')
local now_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local state = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil then
  tokens = capacity -- a new bucket starts full
  ts = now_ms
end

-- Refill for the time that passed since the last update (never above capacity).
local elapsed = math.max(0, now_ms - ts)
tokens = math.min(capacity, tokens + elapsed * refill_per_sec / 1000)

local allowed = 0
local retry_after_ms = 0
if tokens >= required then
  allowed = 1
  tokens = tokens - cost
else
  retry_after_ms = math.ceil((required - tokens) * 1000 / refill_per_sec)
end

redis.call('HSET', key, 'tokens', tokens, 'ts', now_ms)
-- Forget idle buckets: after this long the bucket would be full again anyway
-- (including paying off any debt), so deleting it changes nothing.
local refill_ms = math.ceil((capacity - tokens) * 1000 / refill_per_sec)
redis.call('PEXPIRE', key, refill_ms + 1000)

return { allowed, math.floor(tokens), retry_after_ms }
