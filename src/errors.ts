export const ExitCode = {
  Success: 0,
  Unexpected: 1,
  InvalidInput: 2,
  Stopped: 3,
  Unavailable: 4,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export class ConnectorError extends Error {
  readonly exitCode: ExitCode;

  constructor(exitCode: ExitCode, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

export function invalidInput(message: string): ConnectorError {
  return new ConnectorError(ExitCode.InvalidInput, message);
}

export function stopped(message: string): ConnectorError {
  return new ConnectorError(ExitCode.Stopped, message);
}
