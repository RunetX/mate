import * as os from 'node:os';

// The installed EDT reads OS properties from the JVM, which omits the Windows
// edition and build. Keep Execute and create_session consistent on the same host.
export function talksEnvironment(name = os.version(), release = os.release(), arch = os.arch()) {
  const windows = /^(Windows (?:10|11))\b/.exec(name);
  return {
    os_name: windows?.[1] ?? name,
    os_version: windows ? release.split('.').slice(0, 2).join('.') : release,
    arch: arch === 'x64' ? 'amd64' : arch,
  };
}

export function talksProcessor(osName: string, model: string | undefined) {
  return /^Windows (?:10|11)$/.test(osName) && process.env.PROCESSOR_IDENTIFIER || model;
}
