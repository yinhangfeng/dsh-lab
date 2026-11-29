/** Metadata used solely to order local public Client declaration generation. */
export interface ClientDeclarationPackage {
  readonly manifest: {
    readonly name: string
    readonly dependencies?: Readonly<Record<string, string>>
    readonly peerDependencies?: Readonly<Record<string, string>>
    readonly devDependencies?: Readonly<Record<string, string>>
  }
  readonly config: string
}
export declare function clientDeclarationOrder<T extends ClientDeclarationPackage>(packages: readonly T[]): T[]
export declare function compileClientTypes(): Promise<void>
