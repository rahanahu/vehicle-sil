import { readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { REPOSITORY } from './gui-server';
import type { MockGuiServer } from './mock-gui-server';

const contentTypes: Record<string, string> = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
};

export async function openMockAngular(
  page: Page,
  server: MockGuiServer,
  path = '/',
): Promise<void> {
  const dist = join(REPOSITORY, 'gui', 'web', 'dist', 'browser');
  for (const file of readdirSync(dist)) {
    const contentType = contentTypes[extname(file)];
    if (contentType)
      server.routes.set('/' + file, { contentType, body: readFileSync(join(dist, file)) });
  }
  server.routes.set(path, {
    contentType: 'text/html',
    body: readFileSync(join(dist, 'index.html')),
  });
  await page.goto(server.urlFor(path));
}
