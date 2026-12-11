import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { loadEnv } from 'vite';

import { defineConfig } from 'astro/config';

import sitemap from '@astrojs/sitemap';
import tailwind from '@astrojs/tailwind';
import mdx from '@astrojs/mdx';
import partytown from '@astrojs/partytown';
import icon from 'astro-icon';
import compress from 'astro-compress';
import type { AstroIntegration } from 'astro';

import astrowind from './vendor/integration';
import { DENTAL_INDEXABLE, DENTAL_PATH } from './src/data/ai-seo-dental';

import { readingTimeRemarkPlugin, responsiveTablesRehypePlugin, lazyImagesRehypePlugin } from './src/utils/frontmatter';
import rehypeExternalLinks from 'rehype-external-links';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Sitemap lastmod for blog posts comes from frontmatter (updateDate, else publishDate),
// so a refreshed post signals its real change date instead of the build time.
const POST_DIR = path.resolve(__dirname, './src/data/post');
const postLastmod = new Map<string, string>();
for (const file of fs.readdirSync(POST_DIR)) {
  if (!/\.mdx?$/.test(file)) continue;
  const frontmatter = fs.readFileSync(path.join(POST_DIR, file), 'utf8').split(/^---\s*$/m)[1] || '';
  const date = (frontmatter.match(/^updateDate:\s*(\S+)/m) || frontmatter.match(/^publishDate:\s*(\S+)/m))?.[1];
  if (date && !isNaN(Date.parse(date))) postLastmod.set(file.replace(/\.mdx?$/, ''), new Date(date).toISOString());
}

const hasExternalScripts = true;
const whenExternalScripts = (items: (() => AstroIntegration) | (() => AstroIntegration)[] = []) =>
  hasExternalScripts ? (Array.isArray(items) ? items.map((item) => item()) : [items()]) : [];

export default defineConfig({
  output: 'static',

  integrations: [
    tailwind({
      applyBaseStyles: false,
    }),
    sitemap({
      filter: (page) =>
        !page.includes('/tag/') &&
        !page.includes('/category/') &&
        !/\/blog\/\d+$/.test(page) &&
        !page.includes('/changelog') &&
        !page.includes('/next-steps') &&
        !page.endsWith('/shopify-app/tools') &&
        !page.endsWith('/shopify-app/tools/') &&
        !page.includes('listing-grader/report') &&
        !page.includes('/case-studies/left-foot-software/slides') &&
        // A noindex page stays out of the sitemap. One switch in src/data/ai-seo-dental.ts controls both.
        (DENTAL_INDEXABLE || !page.includes(DENTAL_PATH)),
      lastmod: new Date(),
      serialize(item) {
        const slug = item.url.match(/\/blog\/([^/]+)\/?$/)?.[1];
        const lastmod = slug && postLastmod.get(slug);
        if (lastmod) item.lastmod = lastmod;
        return item;
      },
    }),
    mdx(),
    icon({
      include: {
        tabler: ['*'],
        'flat-color-icons': [
          'template',
          'gallery',
          'approval',
          'document',
          'advertising',
          'currency-exchange',
          'voice-presentation',
          'business-contact',
          'database',
        ],
      },
    }),

    // `forward` is intentionally empty. It used to contain 'dataLayer.push' so that
    // Partytown would relay analytics calls into the web worker running gtag.js.
    // Google Analytics no longer runs in the worker (see src/config.yaml), so that
    // forward installs a main-thread dataLayer.push proxy that ships events into a
    // worker with no gtag in it. Any event fired before gtag.js finishes loading
    // would be queued there and silently lost. Verified 2026-07-21.
    ...whenExternalScripts(() =>
      partytown({
        config: { forward: [] },
      })
    ),

    compress({
      CSS: true,
      HTML: {
        'html-minifier-terser': {
          removeAttributeQuotes: false,
        },
      },
      Image: false,
      JavaScript: true,
      SVG: false,
      Logger: 1,
      // Domain-verification files must ship byte-identical (OpenAI business profile).
      Exclude: [(File: string) => File.includes('openai-business-profile-')],
    }),

    astrowind({
      config: './src/config.yaml',
    }),
  ],

  image: {
    domains: ['cdn.pixabay.com'],
  },

  markdown: {
    remarkPlugins: [readingTimeRemarkPlugin],
    rehypePlugins: [
      responsiveTablesRehypePlugin,
      lazyImagesRehypePlugin,
      [rehypeExternalLinks, { target: '_blank', rel: ['noopener', 'noreferrer'] }],
    ],
  },

  vite: {
    resolve: {
      alias: {
        '~': path.resolve(__dirname, './src'),
      },
    },
    plugins: [
      {
        name: 'dev-api-proxy',
        configureServer(server) {
          server.middlewares.use('/api/get-transcript', async (req, res) => {
            if (req.method === 'OPTIONS') {
              res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' });
              res.end();
              return;
            }
            if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }

            let body = '';
            for await (const chunk of req) body += chunk;
            const { url } = JSON.parse(body);

            // Extract video ID
            const m = url?.match(/(?:[?&]v=|youtu\.be\/|\/(?:embed|v|shorts)\/)([\w-]{11})/) || [];
            const videoId = m[1];
            if (!videoId) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Invalid YouTube URL' })); return; }

            // Same adapter the production function uses, so dev and prod cannot drift.
            // `.env` is not in process.env under `astro dev`; load it and expose the key.
            const env = loadEnv('development', process.cwd(), '');
            if (env.TRANSCRIPT_API_KEY) process.env.TRANSCRIPT_API_KEY = env.TRANSCRIPT_API_KEY;
            // ssrLoadModule lets Vite transform the .ts file; a plain import() from the bundled
            // config would be resolved by Node, which cannot load TypeScript.
            const { getTranscript } = (await server.ssrLoadModule(
              path.resolve(__dirname, 'netlify/functions/lib/transcript.ts')
            )) as typeof import('./netlify/functions/lib/transcript');

            const json = (status: number, payload: unknown) => {
              res.writeHead(status, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(payload));
            };

            try {
              const result = await getTranscript(videoId);
              if (result.status === 'ok') {
                const t = result.transcript;
                json(200, { videoId, title: t.title, channel: t.channel, thumbnail: t.thumbnail, lang: t.lang, segments: t.segments, cached: result.cached });
              } else if (result.status === 'unavailable') {
                json(422, { error: 'No transcript found. The video may not exist, may be private, or may have no captions.', code: 'no_captions' });
              } else if (result.status === 'quota') {
                json(429, { error: 'quota_exceeded' });
              } else {
                json(503, { error: 'The transcript service is temporarily unavailable. Please try again later.' });
              }
            } catch {
              // Upstream unreachable (DNS/TLS/refused). 503, matching netlify/functions/get-transcript.ts.
              json(503, { error: 'The transcript service is temporarily unavailable. Please try again later.' });
            }
          });

          // generate-chapters.ts is a Netlify Functions v2 handler: `export default async
          // (request: Request) => Response`, the same shape as extract-video-metadata.ts and
          // analyze-description.ts. Rather than re-implement its many status branches here the way
          // the get-transcript route above does, bridge the real Fetch API Request/Response the
          // function already speaks, so dev and prod run the exact same code path.
          server.middlewares.use('/api/generate-chapters', async (req, res) => {
            if (req.method === 'OPTIONS') {
              res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' });
              res.end();
              return;
            }

            let body = '';
            for await (const chunk of req) body += chunk;

            // `.env` is not in process.env under `astro dev`; load it and expose the keys this
            // function reads directly from process.env.
            const env = loadEnv('development', process.cwd(), '');
            if (env.TRANSCRIPT_API_KEY) process.env.TRANSCRIPT_API_KEY = env.TRANSCRIPT_API_KEY;
            if (env.GEMINI_API_KEY) process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;

            const mod = (await server.ssrLoadModule(
              path.resolve(__dirname, 'netlify/functions/generate-chapters.ts')
            )) as { default: (request: Request) => Promise<Response> };

            const headers = new Headers();
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string') headers.set(key, value);
              else if (Array.isArray(value)) headers.set(key, value.join(', '));
            }

            try {
              const request = new Request('http://localhost' + req.url, {
                method: req.method,
                headers,
                body: req.method === 'POST' ? body : undefined,
              });
              const response = await mod.default(request);
              res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
              res.end(await response.text());
            } catch (e) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'The AI chapter writer failed to load in dev.', detail: String(e).slice(0, 300) }));
            }
          });
        },
      },
    ],
  },
});
