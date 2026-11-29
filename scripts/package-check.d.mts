/**
 * Validate static release contents; runtime/native qualification is separate.
 *
 * `notRun` lists the rules the build shape cannot evaluate (a minified bundle has no
 * indentation to pair dictionary tables by); a caller reports them instead of counting
 * them as passed.
 */
export declare function checkPackage(directory: string): Promise<{ notRun: string[] }>
export declare function bundlePatchRows(
  patch: unknown,
  packageName: string,
): Array<{ id: string; name: string; config?: Record<string, unknown> }>
export declare function validateDependencyName(name: string): void
export declare function validateSelectedPackage(
  name: string,
  range: string,
  selected: { name?: string; version?: string },
): void
