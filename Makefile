# imux-ext: make, make check, make package (the archives the stores take).

NPM     ?= npm
VERSION := $(shell node -p "require('./package.json').version")
PKG     := dist/packages

.PHONY: all deps build watch firefox chrome check typecheck lint test package \
        lint-firefox run-firefox run-chrome version clean distclean help

all: build

help:
	@echo "make deps          install the dependencies (npm ci)"
	@echo "make build         dist/firefox and dist/chrome"
	@echo "make watch         rebuild both on change"
	@echo "make check         typecheck, build, lint (eslint, web-ext) and test"
	@echo "make package       check, then $(PKG)/imux-ext-$(VERSION)-{firefox,chrome,source}.zip"
	@echo "make run-firefox   a fresh Firefox with the extension (web-ext run)"
	@echo "make run-chrome    a fresh Chromium with the extension"
	@echo "make clean         remove dist/"

node_modules: package.json package-lock.json
	$(NPM) ci
	@touch node_modules

deps: node_modules

build: node_modules
	node build.mjs

watch: node_modules
	node build.mjs --watch

firefox chrome: build

typecheck: node_modules
	npx tsc --noEmit

lint: build
	npx eslint .
	npx web-ext lint --source-dir dist/firefox --self-hosted=false

test: node_modules
	npx vitest run

check: typecheck build lint test

# The stores take a zip of each build; addons.mozilla.org also asks for the
# source of a bundled add-on, made from what git tracks at HEAD.
package: check
	@git diff --quiet HEAD -- || echo "warning: uncommitted changes are not in the source archive"
	node build.mjs --zip
	@ls -l $(PKG)

run-firefox: build
	npx web-ext run --source-dir dist/firefox --target firefox-desktop

run-chrome: build
	npx web-ext run --source-dir dist/chrome --target chromium

version:
	@echo $(VERSION)

clean:
	rm -rf dist

distclean: clean
	rm -rf node_modules
