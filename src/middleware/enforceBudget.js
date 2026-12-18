// Enforces a project's monthly budget on /v1/chat.
//
//   estimate = prompt tokens (≈ chars/4) × input price + max_tokens × output price
//
// That's the WORST case for this request (the answer can't be longer than
// max_tokens). We reserve it before calling the provider, then settle the
// real cost when the response ends.
//
// Response headers:
//   X-Budget-Remaining-Usd        what's left after this reservation
//   X-Budget-Warning              "80%" when past warnAtPercent, "exceeded" under the warn policy
//   X-Budget-Downgraded-From      the model the client asked for, if we downgraded
import { AppError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { costNanoUsd, nanoToUsd } from '../lib/cost.js';
import { getModel } from '../providers/catalog.js';
import { estimateTokens } from '../providers/mock.js';
import { usdToNano } from '../services/budget.service.js';

export function enforceBudget(budgets, { failOpen, defaultMaxTokens }) {
  return async (req, res, next) => {
    const settings = req.auth.budget;
    if (!settings) return next(); // this project has no budget

    const body = req.valid.body;
    let model = getModel(body.model);
    if (!model) return next(); // unknown model: the handler returns 400

    const unavailable = (why) => {
      logger.warn('budget check unavailable', { why, failOpen });
      if (!failOpen) throw new AppError(503, 'budget_unavailable', 'Budget checks are temporarily unavailable');
    };
    if (!budgets) {
      unavailable('no redis');
      return next();
    }

    const { projectId } = req.auth;
    const limitNano = usdToNano(settings.monthlyUsd);
    const promptTokens = body.messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    const estimateFor = (m) =>
      costNanoUsd(m.price, { promptTokens, completionTokens: body.max_tokens ?? defaultMaxTokens });

    let estimateNano = estimateFor(model);
    let r;
    try {
      r = await budgets.reserve(projectId, { limitNano, estimateNano });

      // Policy "downgrade": try the cheaper model before giving up.
      if (!r.allowed && settings.policy === 'downgrade') {
        const cheaper = getModel(settings.downgradeModel);
        if (cheaper && cheaper.id !== model.id) {
          const cheaperEstimate = estimateFor(cheaper);
          const r2 = await budgets.reserve(projectId, { limitNano, estimateNano: cheaperEstimate });
          if (r2.allowed) {
            res.set('X-Budget-Downgraded-From', model.id);
            body.model = cheaper.id; // the handler now uses the cheaper model
            model = cheaper;
            estimateNano = cheaperEstimate;
            r = r2;
          }
        }
      }

      // Policy "warn": let it through anyway, but say so.
      if (!r.allowed && settings.policy === 'warn') {
        r = await budgets.reserve(projectId, { limitNano, estimateNano, force: true });
        res.set('X-Budget-Warning', 'exceeded');
      }
    } catch (err) {
      unavailable(err.name); // Redis error
      return next();
    }

    if (!r.allowed) {
      // 402 Payment Required: the request is fine, the money isn't there.
      throw new AppError(402, 'budget_exceeded', 'Monthly budget exceeded for this project', {
        month: r.month,
        budgetUsd: settings.monthlyUsd,
        spentUsd: nanoToUsd(r.spentNano),
        reservedUsd: nanoToUsd(r.reservedNano),
        policy: settings.policy,
      });
    }

    const remaining = Math.max(0, limitNano - r.spentNano - r.reservedNano);
    res.set('X-Budget-Remaining-Usd', nanoToUsd(remaining).toFixed(6));
    const usedPercent = (r.spentNano / limitNano) * 100;
    if (!res.get('X-Budget-Warning') && usedPercent >= settings.warnAtPercent) {
      res.set('X-Budget-Warning', `${Math.floor(usedPercent)}%`);
    }

    // Settle when the response is over, whatever happened (success, error,
    // stream, disconnect). A failed request costs 0 and just frees its reservation.
    const month = r.month;
    res.once('close', () => {
      const used = res.locals.usage ?? { promptTokens: 0, completionTokens: 0 };
      const actualNano = costNanoUsd(getModel(res.locals.model ?? model.id)?.price, used);
      budgets
        .settle(projectId, month, { estimateNano, actualNano })
        .catch((err) => logger.warn('budget settle failed', { name: err.name }));
    });
    next();
  };
}
