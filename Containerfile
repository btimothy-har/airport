FROM docker.io/oven/bun:1.4.4

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates git procps \
	&& rm -rf /var/lib/apt/lists/*

# Extensions import `@oh-my-pi/*`, which resolves only inside omp. Module lookup walks up
# from /repo to /node_modules, so linking it to the install makes omp visible to bun and tsc.
# The omp release the extensions are tested against is pinned in ci/package.json, where Dependabot
# bumps it; a non-empty OMP_VERSION (CI's weekly run builds with `latest`) replaces it.
# typescript and @types/bun are pinned here and not bumped.
WORKDIR /tools
COPY ci/package.json ./
ARG OMP_VERSION=
RUN bun install \
	&& bun add typescript@5.9.3 @types/bun@1.4.4 ${OMP_VERSION:+@oh-my-pi/pi-coding-agent@$OMP_VERSION} \
	&& ln -s /tools/node_modules /node_modules

# omp refuses to start without a model; the tests stop before any provider request is sent.
ENV PATH="/tools/node_modules/.bin:${PATH}" ANTHROPIC_API_KEY=placeholder-no-requests-are-sent

WORKDIR /repo
