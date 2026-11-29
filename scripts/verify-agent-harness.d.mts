export declare const REQUIRED_DOCS: string[]
export interface AgentHarnessCheck {
  ok: boolean
  checked: string[]
  skills: string[]
  errors: string[]
  boundary: string
}
export declare function verifyAgentHarness(directory: string): Promise<AgentHarnessCheck>
export declare function main(args?: string[]): Promise<number>
