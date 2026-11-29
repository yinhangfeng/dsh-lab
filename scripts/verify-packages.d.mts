/** Publishable packages the static gate covers, plus the workspace enumeration it is checked against. */
export declare const PUBLISHED_PACKAGES: readonly string[]
export declare function workspacePackages(root?: string): Promise<string[]>
