-- Atomically RESERVE an estimated cost against a monthly budget.
--
-- The budget hash holds two integers (nano-USD):
--   spent     cost of finished requests this month
--   reserved  worst-case cost of requests still running
--
-- A request may start only if  spent + reserved + estimate <= limit.
-- Counting `reserved` is what stops 50 concurrent requests from all seeing
-- "$0.10 left" and together spending $5. Doing check + reserve in one Lua
-- script makes it atomic across all gateway instances.
--
-- KEYS[1]  budget hash, e.g. budget:<projectId>:2026-12
-- ARGV[1]  limit (nano-USD)
-- ARGV[2]  estimate (nano-USD)
-- ARGV[3]  ttl seconds (key outlives its month, then disappears)
-- ARGV[4]  force: 1 = reserve even if over the limit ("warn" policy)
--
-- Returns { allowed (1/0), spent, reserved (after this call) }

local key = KEYS[1]
local limit = tonumber(ARGV[1])
local estimate = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local force = ARGV[4] == '1'

local spent = tonumber(redis.call('HGET', key, 'spent') or '0')
local reserved = tonumber(redis.call('HGET', key, 'reserved') or '0')

if force or spent + reserved + estimate <= limit then
  reserved = redis.call('HINCRBY', key, 'reserved', estimate)
  redis.call('EXPIRE', key, ttl)
  return { 1, spent, reserved }
end
return { 0, spent, reserved }
