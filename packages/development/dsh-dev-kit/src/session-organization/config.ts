/** Host-only Config schema. Browser code imports config-policy instead of this module. */
import z from '@deepseek-ai/schemastery'
import {
  SESSION_ORGANIZATION_MODEL_ROUTES,
  SESSION_ORGANIZATION_MODEL_LIMITS,
  SESSION_ORGANIZATION_MODEL_ID_MAX_LENGTH,
} from './config-policy.js'

/** Compatibility for existing Host imports; pure policy has one authority. */
export * from './config-policy.js'

const identitySchema = () =>
  z
    .string()
    .min(1)
    .max(SESSION_ORGANIZATION_MODEL_ID_MAX_LENGTH)
    .pattern(/^[^\0]+$/)
const budgetSchema = (key: keyof typeof SESSION_ORGANIZATION_MODEL_LIMITS) => {
  const limit = SESSION_ORGANIZATION_MODEL_LIMITS[key]
  return z.number().step(1).min(limit.min).max(limit.max).default(limit.default)
}

/**
 * Each fixed child path is volatile. Parent imports this plain row directly:
 * do NOT append `.volatile()` to it, since Schemastery forbids nested references.
 * Pair validation is performed by the runtime resolver before request admission.
 */
export const SessionOrganizationModelConfigSchema = z.object({
  route: z
    .union(SESSION_ORGANIZATION_MODEL_ROUTES.map((route) => z.const(route)))
    .default('session')
    .volatile(),
  provider: identitySchema().volatile(),
  model: identitySchema().volatile(),
  maxInputBytes: budgetSchema('maxInputBytes').volatile(),
  maxOutputBytes: budgetSchema('maxOutputBytes').volatile(),
  maxOutputTokens: budgetSchema('maxOutputTokens').volatile(),
  timeoutMs: budgetSchema('timeoutMs').volatile(),
  titleMaxLength: budgetSchema('titleMaxLength').volatile(),
})
