import z from '@deepseek-ai/schemastery'

/** Public connection settings only; code-server owns its process and credentials. */
export interface CodeServerConfig {
  /** Empty derives the current page's scheme/hostname with `port`. */
  origin: string
  /** Used only when `origin` is empty; code-server's own default is 8080. */
  port: number
  /** Absolute reverse-proxy mount prefix, e.g. `/tools/code/`. */
  basePath: string
}

export const CodeServerConfig: z<CodeServerConfig> = z.object({
  origin: z.string().default(''),
  port: z.number().step(1).min(1).max(65_535).default(8080),
  basePath: z.string().default('/'),
})
