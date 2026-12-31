# Deployment

This repository is an npm workspaces monorepo. Deployables (`web`, and later `datagen`) share the `db` workspace package, so **never run `npm install` inside an individual app directory** and **never commit compiled output** such as `db/dist`.

Install from the repository root:

```bash
npm ci
```

Commit source, config, and lockfiles only. Build output is produced during deployment.

---

## Prerequisites: making `@constellation/db` buildable

Both Vercel and Docker deployments assume `db` compiles to JavaScript in `db/dist` and exposes that output through its `package.json`.

`db/package.json` (key fields):

```json
{
  "name": "@constellation/db",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.json"
  },
  "dependencies": {
    "drizzle-orm": "^0.45.4",
    "postgres": "^4.4.0"
  },
  "devDependencies": {
    "dotenv": "^18.0.10",
    "drizzle-kit": "^0.31.11"
  }
}
```

Add `db/tsconfig.json` with `outDir: "dist"`, `rootDir: "."` (or `src`), and `declaration: true`.

Add the workspace dependency to consuming apps (`web/package.json`, and later `datagen/package.json`):

```json
{
  "dependencies": {
    "@constellation/db": "*"
  }
}
```

Then run `npm install` once at the repository root to update the lockfile.

Do **not** create the database client at module import time. Export a lazy factory/getter so builds do not require `DATABASE_URL` to be present:

```ts
// db/index.ts (conceptual)
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';

let client: ReturnType<typeof createDb> | undefined;

function createDb() {
	const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
	return drizzle(sql);
}

export function getDb() {
	client ??= createDb();
	return client;
}
```

Add build output to `.gitignore`:

```gitignore
dist/
```

---

## Vercel

Each deployable is a separate Vercel project pointing at the **same Git repository**, with a different **Root Directory**:

| Vercel project | Root Directory | Purpose |
| --- | --- | --- |
| `constellation-web` | `web` | Public SvelteKit app |
| `constellation-datagen` | `datagen` | Future data generation service/job |

Both projects build `@constellation/db` before their own build, using the prebuild method described below.

### Shared Vercel project settings

For every project:

- **Framework Preset**: SvelteKit for `web`; appropriate preset (or "Other") for `datagen`.
- **Include source files outside of the Root Directory in the Build Step**: **enabled**. This is required so `db/` and the root `node_modules` workspace links are available.
- **Install Command**: leave default if Vercel detects the root workspace; otherwise set an explicit root install, e.g.:
  ```bash
  cd .. && npm ci
  ```
- **Environment Variables**: add production/preview variables in each project (for example `DATABASE_URL`). Use a pooled Postgres connection string for serverless workloads, and keep `max` connections low (`1`).
- **Ignored Build Step** (optional, avoids rebuilding both projects on unrelated commits). When Vercel runs this from the Root Directory, for `web`:
  ```bash
  git diff --quiet HEAD^ HEAD -- . ../db ../package.json ../package-lock.json
  ```
  For `datagen`:
  ```bash
  git diff --quiet HEAD^ HEAD -- . ../db ../package.json ../package-lock.json
  ```
  If your project runs commands from the repository root instead, prefix the paths with `web/` or `datagen/`. Adjust for first-commit/force-push cases as needed.

### Web (`/web`)

#### 1. Use the Vercel adapter

Install it from the repository root:

```bash
npm install -D @sveltejs/adapter-vercel --workspace @constellation/web
```

Update `web/svelte.config.js`:

```js
import adapter from '@sveltejs/adapter-vercel';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	compilerOptions: {
		runes: ({ filename }) =>
			filename.split(/[/\\]/).includes('node_modules') ? undefined : true
	},
	kit: {
		adapter: adapter()
	}
};

export default config;
```

#### 2. Build `db` with a prebuild step

Add a `prebuild` script to `web/package.json`. npm automatically runs `prebuild` before `build`, and `cd ..` moves to the workspace root so the `db` workspace build runs first:

```json
{
	"scripts": {
		"dev": "vite dev",
		"prebuild": "cd .. && npm run build --workspace @constellation/db",
		"build": "vite build",
		"preview": "vite preview"
	}
}
```

This means Vercel's default build command (`npm run build`) in `web` will:

1. Install all workspace dependencies once from the repository root.
2. Run `web`'s `prebuild` → compile `@constellation/db` into `db/dist`.
3. Run `vite build` for the SvelteKit app.

If you prefer not to use the npm `prebuild` lifecycle, the equivalent Vercel **Build Command** override is:

```bash
cd .. && npm run build --workspace @constellation/db && npm run build --workspace @constellation/web
```

Keep build output out of Git; Vercel generates `db/dist` during each deployment.

#### 3. Environment and runtime notes

- Import Drizzle/database code only from server-side files (`+page.server.ts`, `+server.ts`, `*.server.ts`, hooks) and read secrets via `$env/dynamic/private` or `$env/static/private`.
- Use a pooled Postgres URL for Vercel serverless functions.
- If `web` is fully prerendered/static, `adapter-vercel` still works; it simply produces the appropriate serverless/static output.
- Do not commit `generated/` data unless the build needs it at deploy time; if it does, either generate it during the build, commit the required artifacts, or store them in a database/object store such as Vercel Blob.

### Datagen (`/datagen`, future)

Create a second Vercel project from the same repository with Root Directory `datagen`. Add the same prebuild pattern to `datagen/package.json`:

```json
{
	"scripts": {
		"prebuild": "cd .. && npm run build --workspace @constellation/db",
		"build": "tsc -p tsconfig.json"
	}
}
```

Then configure the project to run `npm run build` (or override the build command with the same `db` + `datagen` sequence from the repository root).

**Important:** Vercel Functions have execution time limits, so use the right shape for datagen work:

- **Short/HTTP-triggered work**: expose a protected API route (e.g. `api/generate.ts`) and call it manually or with Vercel Cron:
  ```json
  {
    "crons": [
      {
        "path": "/api/generate",
        "schedule": "0 3 * * *"
      }
    ]
  }
  ```
  Protect the route with a secret (for example `CRON_SECRET`, checked against the `Authorization: Bearer ...` header Vercel Cron sends).
- **Long-running jobs** (embeddings, graph building, Neo4j loading): do not run them inside a Vercel Function. Trigger them elsewhere — GitHub Actions on a schedule/manual dispatch, or a container worker on Fly.io/Railway/Render. The Vercel `datagen` project can still host a small API/trigger endpoint if you need one.
- Set the same shared database environment variables in both the `web` and `datagen` Vercel projects.

---

## Docker

Docker is useful when you want one self-contained image (for example, running `web` on any container host, or running `datagen` as a long-lived worker/cron container).

Docker builds still run from the **repository root** so npm workspaces and the shared `db` package are available.

### Web container

Docker needs SvelteKit's Node adapter instead of the Vercel adapter. Install it:

```bash
npm install -D @sveltejs/adapter-node --workspace @constellation/web
```

Select the adapter based on an environment variable so Vercel and Docker can share the same config:

```js
// web/svelte.config.js
import adapterVercel from '@sveltejs/adapter-vercel';
import adapterNode from '@sveltejs/adapter-node';

const useNode = process.env.BUILD_TARGET === 'docker';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	compilerOptions: {
		runes: ({ filename }) =>
			filename.split(/[/\\]/).includes('node_modules') ? undefined : true
	},
	kit: {
		adapter: useNode ? adapterNode() : adapterVercel()
	}
};

export default config;
```

Add the prebuild step to `web/package.json` (same as the Vercel setup), or run the `db` build explicitly in the Dockerfile (shown below).

Create a root `Dockerfile`:

```dockerfile
# syntax=docker/dockerfile:1

FROM node:24-alpine AS deps
WORKDIR /app

# Copy all workspace manifests so npm ci can link the workspaces.
COPY package.json package-lock.json ./
COPY web/package.json ./web/
COPY db/package.json ./db/
COPY scripts/package.json ./scripts/
# When /datagen is added to the root workspaces, copy its package.json here too.

RUN npm ci

FROM deps AS build
WORKDIR /app

COPY db ./db
COPY web ./web

# adapter-node is selected when BUILD_TARGET=docker.
ENV BUILD_TARGET=docker
RUN npm run build --workspace @constellation/db \
	&& npm run build --workspace @constellation/web

FROM node:24-alpine AS prod-deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY web/package.json ./web/
COPY db/package.json ./db/
COPY scripts/package.json ./scripts/
# COPY datagen/package.json ./datagen/

RUN npm ci --omit=dev

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/db/package.json ./db/package.json
COPY --from=build /app/db/dist ./db/dist
COPY --from=build /app/web/package.json ./web/package.json
COPY --from=build /app/web/build ./web/build

EXPOSE 3000
CMD ["node", "web/build"]
```

Build and run:

```bash
docker build -t constellation-web .
docker run --rm -p 3000:3000 --env-file .env constellation-web
```

Notes:

- Do not bake secrets into the image. Pass environment variables at runtime (`--env-file`, Kubernetes secrets, platform env settings).
- If the build needs files from `generated/`, copy them into the `build` stage and make sure they are available in your build context/CI. Do not rely on locally generated, gitignored files existing on the build machine.
- `adapter-node` reads `PORT`, `HOST`, and optionally `ORIGIN` at runtime; set `ORIGIN` if your reverse proxy/domain needs it.

### Datagen container

For a long-running or scheduled datagen worker, use a separate image/target that compiles both `db` and `datagen`:

```dockerfile
# syntax=docker/dockerfile:1

FROM node:24-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY db/package.json ./db/
COPY datagen/package.json ./datagen/
# Copy any other workspace package.json files listed in root package.json.

RUN npm ci

COPY db ./db
COPY datagen ./datagen

RUN npm run build --workspace @constellation/db \
	&& npm run build --workspace @constellation/datagen

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production

COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/db/package.json ./db/package.json
COPY --from=build /app/db/dist ./db/dist
COPY --from=build /app/datagen/package.json ./datagen/package.json
COPY --from=build /app/datagen/dist ./datagen/dist

CMD ["node", "datagen/dist/index.js"]
```

Run it on a platform that supports long-running containers (Fly.io, Railway, Render, ECS, Kubernetes, etc.) or schedule it with that platform's cron/job mechanism. A container deployment does not use Vercel's serverless runtime, so it has no per-function timeout for long graph/embedding jobs.

### `.dockerignore`

Keep build contexts small and avoid leaking local secrets:

```dockerignore
node_modules
**/node_modules
.git
.vercel
**/.svelte-kit
**/dist
**/build
.env
.env.*
```
