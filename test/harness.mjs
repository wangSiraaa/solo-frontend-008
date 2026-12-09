// Test bootstrap: make Chromium runnable on minimal Linux images.
//
// Playwright's Chromium needs a handful of system shared libraries. When those
// are not installed system-wide (no root), we can point the dynamic loader at
// locally-extracted copies. Set SYS_LIB_ROOT to override the search location.
import { existsSync } from 'node:fs';

const CANDIDATE_DIRS = [
  process.env.SYS_LIB_ROOT,
  '/tmp/syslibs/root/usr/lib/aarch64-linux-gnu',
  '/tmp/syslibs/root/usr/lib/x86_64-linux-gnu',
  '/tmp/syslibs/root/usr/lib',
  '/tmp/syslibs/root/lib/aarch64-linux-gnu',
  '/tmp/syslibs/root/lib/x86_64-linux-gnu',
  '/tmp/syslibs/root/usr/lib/aarch64-linux-gnu/nss',
].filter(Boolean);

const present = CANDIDATE_DIRS.filter((dir) => existsSync(dir));
if (present.length) {
  const joined = present.join(':');
  process.env.LD_LIBRARY_PATH = process.env.LD_LIBRARY_PATH
    ? `${joined}:${process.env.LD_LIBRARY_PATH}`
    : joined;
}
