import { HOUR, MINUTE, RateLimiter } from "@freecorps/ember-rate-limit";
import { components } from "./_generated/server";

export const limiter = new RateLimiter(components.rateLimit, {
  access: { kind: "token bucket", rate: 6, period: HOUR },
  upload: { kind: "token bucket", rate: 60, period: MINUTE },
  invalidKey: { kind: "token bucket", rate: 30, period: MINUTE },
});
