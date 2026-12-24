HERDR_HOME_EXPLICIT := $(if $(strip $(HERDR_HOME)),$(filter-out undefined,$(origin HERDR_HOME)))
HERDR_HOME ?= $(HOME)/.config/herdr-app
CONTAINER ?= podman
# Empty means the version pinned in ci/package.json; `OMP_VERSION=latest` tests against the newest omp.
OMP_VERSION ?=
# Server-only install: a first install needs SERVER=1 (builds airport-server in release mode and lays bin/airport-server); omitted or SERVER=0 keeps an existing server install.
SERVER ?=
SERVER_ON := $(filter-out 0,$(SERVER))
# These omp-session tests do not need a server; the rest run in server-check.
OMP_OFFLINE_TESTS := omp-session/tests/controller/scratchpad-show.test.ts \
	omp-session/tests/flight/tool.test.ts omp-session/tests/flight/tool-end.test.ts \
	omp-session/tests/flight/tool-plan-changes.test.ts omp-session/tests/flight/tool-status.test.ts \
	omp-session/tests/flight/index.test.ts \
	omp-session/tests/flight/end-wait.test.ts \
	omp-session/tests/flight/plan-view-model.test.ts omp-session/tests/flight/plan-view.test.ts \
	omp-session/tests/reporter/publish.test.ts omp-session/tests/shared/omp-commands.test.ts \
	omp-session/tests/shared/plans-store.test.ts
OMP_SERVER_TESTS := $(filter-out $(OMP_OFFLINE_TESTS),$(shell find omp-session/tests -name '*.test.ts' | sort))
# Server-backed tests partitioned into four disjoint shards; server-rest catches any remainder.
ALL_SERVER_TESTS := $(sort $(shell find server/tests client/tests cli/tests -name '*.test.ts') $(OMP_SERVER_TESTS) extras/tests/extras-omp.test.ts)
SERVER_TEST_SHARD_extension-omp := $(filter omp-session/tests/shared/extension-omp.test.ts,$(ALL_SERVER_TESTS))
SERVER_TEST_SHARD_omp-session-shared := $(filter omp-session/tests/shared/%,$(filter-out $(SERVER_TEST_SHARD_extension-omp),$(ALL_SERVER_TESTS)))
SERVER_TEST_SHARD_cli := $(filter cli/tests/%,$(filter-out $(SERVER_TEST_SHARD_extension-omp) $(SERVER_TEST_SHARD_omp-session-shared),$(ALL_SERVER_TESTS)))
SERVER_TEST_SHARD_server-rest := $(filter-out $(SERVER_TEST_SHARD_extension-omp) $(SERVER_TEST_SHARD_omp-session-shared) $(SERVER_TEST_SHARD_cli),$(ALL_SERVER_TESTS))
SERVER_TEST_SHARD ?=
SERVER_TESTS ?= $(if $(SERVER_TEST_SHARD),$(SERVER_TEST_SHARD_$(SERVER_TEST_SHARD)),$(ALL_SERVER_TESTS))
# Defaults to the container-tested TypeScript areas; CI passes one area's folders or files.
TESTS ?= core/tests $(OMP_OFFLINE_TESTS) herdr-views/tests prompts/tests $(shell find extras/tests -name '*.test.ts' ! -name 'extras-omp.test.ts' | sort) imports.test.ts
# The tag hashes the Containerfile's text, ci/package.json (the only file the Containerfile copies from the build context)
# and OMP_VERSION, so checkouts whose Containerfiles or pinned omp differ build under different tags and the same ones share
# one. It does not cover what the build pulls: the base image, apt and npm packages, or what `latest` names.
IMAGE := airport-ci:$(shell { cat Containerfile ci/package.json; echo '$(OMP_VERSION)'; } | git hash-object --stdin | cut -c1-12)
RUN := $(CONTAINER) run --rm -v "$(CURDIR)":/repo:ro $(IMAGE)

.DEFAULT_GOAL := help
.PHONY: help airport template image check check-omp-session typecheck rust-check server-test server-check

help:
	@printf '%s\n' \
		'Usage: make <target>' \
		'' \
		'  help               Show available targets (default; changes nothing)' \
		'  typecheck          Run TypeScript typecheck in the test container' \
		'  check              Run container TypeScript tests' \
		'  rust-check         Run Rust fmt, clippy, unit tests, schema freshness, and build' \
		'  server-test        Run native server-backed and live-omp tests' \
		'  server-check       Run rust-check and server-test' \
		'  image              Build the test container image' \
		'  template           Build prompts/templates/FLIGHT_TEMPLATE.md' \
		'  airport            Install into HERDR_HOME (add SERVER=1 for first install or server rebuild)'

ifneq ($(filter airport,$(MAKECMDGOALS)),)
ifeq ($(HERDR_HOME_EXPLICIT),)
ifneq ($(strip $(AIRPORT_ROLE)),)
$(error Refusing to install from an airport session into the default HERDR_HOME ($(HERDR_HOME)); pass HERDR_HOME=<dir> explicitly)
endif
endif
endif

# The development install: builds the Rust `airport` binary (and `airport-server` when SERVER=1) and records the version `dev`. It builds the prompt templates first (`make template`, which needs the test image), so it stays one command. Herdr must be running for that home: it makes the airport layout. It also links $XDG_BIN_HOME/airport (default ~/.local/bin/airport) and binds the airport's keys in <herdr home>/keys.json when its layout:airport section is absent.
airport: template
	cargo build --release --target-dir "$(CURDIR)/target" -p airport
	$(if $(SERVER_ON),cd server && AIRPORT_SERVER_COMMIT="$$(git rev-parse HEAD 2>/dev/null || echo unknown)" cargo build --release --target-dir "$(CURDIR)/server/target")
	./target/release/airport install "$(HERDR_HOME)" $(if $(SERVER_ON),--server "$(CURDIR)/server/target/release/airport-server")
# Builds prompts/templates/FLIGHT_TEMPLATE.md (git-ignored) in the test image against the pinned omp: the install refuses a checkout without it. The controller's template, CONTROLLER_TEMPLATE.md, is a tracked file beside it and is not built.
template: image
	$(CONTAINER) run --rm -v "$(CURDIR)":/repo:ro -v "$(CURDIR)/prompts/templates":/out $(IMAGE) bun /repo/prompts/templates/build.ts /out

# An explicit version skips the layer cache: `latest` would otherwise reuse the omp of its first build.
# `make -s image` prints only the built image's id (`build -q`): the test command in AGENTS.md runs it.
image:
	$(CONTAINER) build -q $(if $(OMP_VERSION),--no-cache --build-arg OMP_VERSION=$(OMP_VERSION)) -t $(IMAGE) -f Containerfile .

# Offline tests and typecheck run in the container so host omp state never leaks into them;
# server-check installs the pinned omp from ci/package.json into server/target/omp and isolates its env per test.
check: image
	$(RUN) bun test $(TESTS)

check-omp-session: TESTS = $(OMP_OFFLINE_TESTS)
check-omp-session: check

typecheck: image
	$(RUN) tsc -p .

# Rust workspace checks, OpenAPI/TypeScript schema freshness, and binary build (runs once in CI).
rust-check:
	cargo fmt --check
	cargo clippy --workspace --all-targets -- -D warnings
	cargo test --workspace
	cargo run -p airport-server -- openapi | diff -u contract/openapi.json -
	bun install --cwd client --frozen-lockfile
	tmp=$$(mktemp) && trap 'rm -f "$$tmp"' EXIT && ./client/node_modules/.bin/openapi-typescript contract/openapi.json -o "$$tmp" && diff -u client/schema.d.ts "$$tmp"
	cargo build --workspace

# Native server-backed and live pinned-omp tests; pass SERVER_TEST_SHARD=<name> or SERVER_TESTS=<paths> to run a subset.
server-test:
	@test -n "$(SERVER_TESTS)" || { echo "Unknown or empty SERVER_TEST_SHARD: $(SERVER_TEST_SHARD)" >&2; exit 1; }
	cargo build --workspace
	# Override any host bunfig minimumReleaseAge so freshly bumped ci/package.json pins and OMP_VERSION=latest install.
	mkdir -p server/target/omp && cp ci/package.json server/target/omp/ && bun install --cwd server/target/omp --minimum-release-age=0 $(if $(OMP_VERSION),&& bun add --cwd server/target/omp --minimum-release-age=0 @oh-my-pi/pi-coding-agent@$(OMP_VERSION))
	ANTHROPIC_API_KEY=placeholder-no-requests-are-sent PATH="$(CURDIR)/server/target/omp/node_modules/.bin:$(PATH)" bun test $(SERVER_TESTS)

# Full native check on a laptop: Rust checks, schema freshness, and every server-backed test.
server-check:
	$(MAKE) rust-check
	$(MAKE) server-test
