// Apply these settings before Node or Lightpanda initializes the macOS allocator.
export const compactAllocator = {
  MallocNanoZone: '0',
  MallocSpaceEfficient: '1',
  MallocMaxMagazines: '1',
  MallocMaxMediumMagazines: '1',
};

export const compactNodeArgument = '--max-semi-space-size=1';

export function applyWorkerMemorySettings(): void {
  if (process.platform !== 'darwin' || !process.execve) return;
  const allocatorReady = Object.entries(compactAllocator).every(([key, value]) => process.env[key] === value);
  const lastHeapArgument = process.execArgv.findLast((arg) => arg.startsWith('--max-semi-space-size='));
  if (allocatorReady && lastHeapArgument === compactNodeArgument) return;
  // Replace the launcher so it does not remain resident during browser sync.
  process.execve(process.execPath, [
    process.execPath, ...process.execArgv, compactNodeArgument, ...process.argv.slice(1),
  ], { ...process.env, ...compactAllocator });
}
