# syntax=docker/dockerfile:1
# OwnClass v3: npm workspaces + TypeScript server + Vite web.
# Do not use this image to open a legacy tutor.db; migration is a separate release gate.
FROM node:24-slim AS build
WORKDIR /repo
COPY . .
# better-sqlite3 ships platform prebuilds; do not invoke node-gyp implicitly.
# esbuild is the one install script needed by the Vite build.
RUN npm ci --ignore-scripts && npm rebuild esbuild \
    && node --input-type=module -e "import Database from 'better-sqlite3'; const db=new Database(':memory:'); db.prepare('SELECT 1').get(); db.close();"
RUN npm run build && npm run gate:all && npm run build --workspace web
RUN npm prune --omit=dev --ignore-scripts

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 OWNCLASS_DATA_DIR=/app/data
# Keep npm workspace symlink targets and their package exports together.
COPY --from=build /repo/package.json /app/package.json
COPY --from=build /repo/node_modules /app/node_modules
COPY --from=build /repo/packages /app/packages
COPY --from=build /repo/extensions /app/extensions
COPY --from=build /repo/apps/authoring-studio /app/apps/authoring-studio
COPY --from=build /repo/apps/server/package.json /app/apps/server/package.json
COPY --from=build /repo/apps/server/dist /app/apps/server/dist
COPY --from=build /repo/apps/web/package.json /app/apps/web/package.json
COPY --from=build /repo/apps/web/node_modules /app/apps/web/node_modules
COPY --from=build /repo/apps/web/dist /app/apps/web/dist
COPY --from=build /repo/docs/dsl /app/docs/dsl
RUN npm ls --omit=dev --all --json > /dev/null
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/public/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/server/dist/start.js"]
