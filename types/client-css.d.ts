/**
 * Stylesheets compiled by the client build (scripts/css-modules.ts).
 * Class names are hashed at build time; `?inline` yields the raw text.
 */
declare module '*.css?inline' {
  const css: string
  export default css
}

declare module '*.css'
