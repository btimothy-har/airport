HERDR_HOME ?= $(HOME)/.config/herdr-app
CONTAINER ?= podman
# Empty means the version pinned in ci/package.json; `OMP_VERSION=latest` tests against the newest omp.
OMP_VERSION ?=
# Defaults to the container-tested TypeScript areas; CI passes one area's folders or files.
TESTS ?= core/tests $(shell find program/tests omp-session/tests -name '*.test.ts' ! -name 'server.test.ts' | sort) herdr-views/tests prompts/tests extras/tests imports.test.ts
# The tag hashes the Containerfile's text, ci/package.json (the only file the Containerfile copies from the build context)
# and OMP_VERSION, so checkouts whose Containerfiles or pinned omp differ build under different tags and the same ones share
# one. It does not cover what the build pulls: the base image, apt and npm packages, or what `latest` names.
IMAGE := airport-ci:$(shell { cat Containerfile ci/package.json; echo '$(OMP_VERSION)'; } | git hash-object --stdin | cut -c1-12)
RUN := $(CONTAINER) run --rm -v "$(CURDIR)":/repo:ro $(IMAGE)

.PHONY: airport template image check typecheck server-check

# The development install: runs this checkout's sources on bun and records the version `dev`. It builds the prompt templates first (`make template`, which needs the test image), so it stays one command. Herdr must be running for that home: it makes the airport layout. It also links $XDG_BIN_HOME/airport (default ~/.local/bin/airport) and binds the airport's keys in <herdr home>/keys.json when its layout:airport section is absent.
# A release is installed with program/install/scripts/install.sh and upgraded with `airport upgrade`.
airport: template
	bun program/cli/cli.ts install "$(HERDR_HOME)"

# Builds prompts/templates/FLIGHT_TEMPLATE.md (git-ignored) in the test image against the pinned omp: the install refuses a checkout without it. The controller's template, CONTROLLER_TEMPLATE.md, is a tracked file beside it and is not built.
template: image
	$(CONTAINER) run --rm -v "$(CURDIR)":/repo:ro -v "$(CURDIR)/prompts/templates":/out $(IMAGE) bun /repo/prompts/templates/build.ts /out

# An explicit version skips the layer cache: `latest` would otherwise reuse the omp of its first build.
# `make -s image` prints only the built image's id (`build -q`): program/install/scripts/release.sh and the test command in AGENTS.md run it.
image:
	$(CONTAINER) build -q $(if $(OMP_VERSION),--no-cache --build-arg OMP_VERSION=$(OMP_VERSION)) -t $(IMAGE) -f Containerfile .

# Tests and typecheck run only in the container: a host omp carries machine state
# (settings, installed plugins, rewritten skill descriptions) that changes the results.
check: image
	$(RUN) bun test $(TESTS)

typecheck: image
	$(RUN) tsc -p .

# Rust server checks, OpenAPI/TypeScript schema freshness, and HTTP behaviour tests run natively on the host/runner.
server-check:
	cd server && cargo fmt --check
	cd server && cargo clippy --all-targets -- -D warnings
	cd server && cargo test
	cd server && cargo run -- openapi | diff -u ../contract/openapi.json -
	bun install --cwd client --frozen-lockfile
	tmp=$$(mktemp) && trap 'rm -f "$$tmp"' EXIT && ./client/node_modules/.bin/openapi-typescript contract/openapi.json -o "$$tmp" && diff -u client/schema.d.ts "$$tmp"
	cd server && cargo build
	bun test server/tests client/tests program/tests/tower/server.test.ts program/tests/flights/server.test.ts program/tests/board/server.test.ts omp-session/tests/shared/server.test.ts omp-session/tests/flight/server.test.ts
