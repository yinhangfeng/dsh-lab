export declare function runChecked(command: string, argv: string[], options?: object): string
export declare function unpackCandidate(
  tarball: string,
): Promise<{ root: string; directory: string; dispose(): Promise<void> }>
