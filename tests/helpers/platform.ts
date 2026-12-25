/**
 * Windows has no POSIX file modes, owners, Unix signals or Unix tools, and the
 * plugin and its tools refuse to read permission-checked files there
 * (tests/windows-discovery.test.ts). Tests that need any of these are declared
 * with `const itPosix = it.skipIf(ON_WINDOWS)`.
 */
export const ON_WINDOWS = process.platform === "win32";
