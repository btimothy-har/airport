HERDR_HOME ?= $(HOME)/.config/herdr-app
CONTAINER ?= podman
# Empty means the version pinned in ci/package.json; `OMP_VERSION=latest` tests against the newest omp.
OMP_VERSION ?=
# Set SERVER=1 with `make airport` to build the Rust server in release mode and lay bin/airport-server (required on a first install or when upgrading from local mode); omitted keeps the installed server binary.
SERVER ?=
# Defaults to the container-tested TypeScript areas; CI passes one area's folders or files.
TESTS ?= core/tests $(shell find program/tests omp-session/tests -name '*.test.ts' ! -name 'server.test.ts' ! -name 'server-omp.test.ts' ! -name 'flight-plan.test.ts' | sort) herdr-views/tests prompts/tests $(shell find extras/tests -name '*.test.ts' ! -name 'extras-omp.test.ts' | sort) imports.test.ts
# The tag hashes the Containerfile's text, ci/package.json (the only file the Containerfile copies from the build context)
# and OMP_VERSION, so checkouts whose Containerfiles or pinned omp differ build under different tags and the same ones share
# one. It does not cover what the build pulls: the base image, apt and npm packages, or what `latest` names.
IMAGE := airport-ci:$(shell { cat Containerfile ci/package.json; echo '$(OMP_VERSION)'; } | git hash-object --stdin | cut -c1-12)
RUN := $(CONTAINER) run --rm -v "$(CURDIR)":/repo:ro $(IMAGE)

.PHONY: airport template image check typecheck server-check

# The development install: builds the Rust `airport` binary (and `airport-server` when SERVER=1) and records the version `dev`. It builds the prompt templates first (`make template`, which needs the test image), so it stays one command. Herdr must be running for that home: it makes the airport layout. It also links $XDG_BIN_HOME/airport (default ~/.local/bin/airport) and binds the airport's keys in <herdr home>/keys.json when its layout:airport section is absent.
airport: template
	cargo build --release -p airport
	$(if $(SERVER),cd server && AIRPORT_SERVER_COMMIT="$$(git rev-parse HEAD 2>/dev/null || echo unknown)" cargo build --release --target-dir "$(CURDIR)/server/target")
	./target/release/airport install "$(HERDR_HOME)" $(if $(SERVER),--server "$(CURDIR)/server/target/release/airport-server")
# Builds prompts/templates/FLIGHT_TEMPLATE.md (git-ignored) in the test image against the pinned omp: the install refuses a checkout without it. The controller's template, CONTROLLER_TEMPLATE.md, is a tracked file beside it and is not built.
template: image
	$(CONTAINER) run --rm -v "$(CURDIR)":/repo:ro -v "$(CURDIR)/prompts/templates":/out $(IMAGE) bun /repo/prompts/templates/build.ts /out

# An explicit version skips the layer cache: `latest` would otherwise reuse the omp of its first build.
# `make -s image` prints only the built image's id (`build -q`): program/install/scripts/release.sh and the test command in AGENTS.md run it.
image:
	$(CONTAINER) build -q $(if $(OMP_VERSION),--no-cache --build-arg OMP_VERSION=$(OMP_VERSION)) -t $(IMAGE) -f Containerfile .

# Local-mode tests and typecheck run in the container so host omp state never leaks into them;
# server-check installs the pinned omp from ci/package.json into server/target/omp and isolates its env per test.
check: image
	$(RUN) bun test $(TESTS)

typecheck: image
	$(RUN) tsc -p .

# Rust server checks, OpenAPI/TypeScript schema freshness, HTTP behaviour tests, and live pinned-omp server tests run natively on the host/runner.
server-check:
	cargo fmt --check
	cargo clippy --workspace --all-targets -- -D warnings
	cargo test --workspace
	cargo run -p airport-server -- openapi | diff -u contract/openapi.json -
	bun install --cwd client --frozen-lockfile
	tmp=$$(mktemp) && trap 'rm -f "$$tmp"' EXIT && ./client/node_modules/.bin/openapi-typescript contract/openapi.json -o "$$tmp" && diff -u client/schema.d.ts "$$tmp"
	cargo build --workspace
	# Override any host bunfig minimumReleaseAge so freshly bumped ci/package.json pins and OMP_VERSION=latest install.
	mkdir -p server/target/omp && cp ci/package.json server/target/omp/ && bun install --cwd server/target/omp --minimum-release-age=0 $(if $(OMP_VERSION),&& bun add --cwd server/target/omp --minimum-release-age=0 @oh-my-pi/pi-coding-agent@$(OMP_VERSION))
	PATH="$(CURDIR)/server/target/omp/node_modules/.bin:$(PATH)" bun test server/tests client/tests cli/tests program/tests/tower/server.test.ts program/tests/flights/server.test.ts program/tests/board/server.test.ts omp-session/tests/shared/server.test.ts omp-session/tests/shared/server-omp.test.ts omp-session/tests/flight/server.test.ts omp-session/tests/flight/flight-plan.test.ts extras/tests/extras-omp.test.ts
