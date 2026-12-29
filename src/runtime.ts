export interface Runtime {
  env: Record<string, string | undefined>;
  now: () => Date;
  sleep: (milliseconds: number) => Promise<void>;
  writeOutput: (text: string) => void;
  writeError: (text: string) => void;
}
