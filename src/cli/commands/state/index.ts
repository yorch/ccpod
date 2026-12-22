import { defineCommand } from 'citty';

export default defineCommand({
  meta: {
    description: 'Manage Claude Code state for a profile',
    name: 'state',
  },
  subCommands: {
    clear: () => import('./clear.ts').then((m) => m.default),
    isolate: () => import('./isolate.ts').then((m) => m.default),
  },
});
