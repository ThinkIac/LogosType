# LogosType

**A declarative resource-oriented programming language for composable software.**

Declare resources. Compose systems.

LogosType extends CoffeeScript 2 with typed resource declarations, extensible resource providers, and machine-readable contracts. It is the language used to explore **DROP - Declarative Resource-Oriented Programming**, presented under the name **DROP Code**.

Instead of encoding every integration inside application code, describe what a resource does and how it may be consumed. A provider defines the semantics of its resource kind; a host resolves, validates, and integrates the declared resources.

Build for humans, applications, and AI agents using the same resource model.

[The DROP paradigm](PARADIGM.md) · [Host capability protocol](docs/logos-capabilities-v1.md) · [Contributing](CONTRIBUTING.md)

## A resource in three lines

```coffee
tool add = (a: number, b: number): number ->
  @description "Add two numbers"
  a + b
```

This declaration describes an operation, its input and output contract, its purpose, and its implementation. The compiler can derive structured declarations from that source. A `tool` provider and a compatible host are required to actually expose it as a tool.

## Why DROP?

- **Declare once:** keep behavior and its contract together, reducing duplicated integration metadata.
- **Extend the vocabulary:** introduce resource kinds through providers rather than requiring a new compiler feature for every integration.
- **Compose by contract:** make resources available through identities and discoverable descriptions, rather than requiring consumers to know their registration machinery.
- **Separate execution from integration:** compile independently of the host that publishes or invokes the resources.
- **Support humans and agents:** let documentation, discovery, and validation use the same structured contracts.

DROP is a proposed programming model, not a claim that resource-oriented computing itself is new. See [PARADIGM.md](PARADIGM.md) for its scope, principles, and relationship to existing approaches.

## Install from GitHub

Requires Node.js 18 or later according to the repository's package manifest.

```bash
npm install ThinkIac/LogosType#main
```

For reproducible builds, pin a verified tag or commit. The package is named `logostype`; this installation example does not assume a published npm registry release.

## Try the compiler without a runtime

```js
const { compileResource } = require('logostype');

const source = `tool add = (a: number, b: number): number ->
  @description "Add two numbers"
  a + b`;

const result = compileResource(source, { filename: 'math.type' });
console.log(result.js);
console.log(result.declarations);
console.log(result.docs);
```

Compilation generates JavaScript and structured declaration information. It does not launch an HTTP service, register an agent tool, or grant access to an external system.

## Define your own resource kind

A provider is declared using `module` (or its alias `type`). The following example illustrates a timer-backed resource with lifecycle callbacks:

```coffee
module task = (resource) ->
  @tag {number} interval
  timer = null
  {
    prepare: ->
      unless resource.metadata.interval > 0
        throw new Error "Expected a positive interval"
    commit: ->
      timer = setInterval resource.handler, resource.metadata.interval
    rollback: -> clearInterval timer if timer?
    dispose: -> clearInterval timer if timer?
  }

task heartbeat = (): void ->
  @interval 5000
  console.log "heartbeat"
```

A compatible host must discover and activate the provider and its consumers. The example schedules a synchronous handler; production schedulers should additionally define failure, concurrency, and cancellation behavior.

The provider owns the integration behavior. `task`, `tool`, and `router` are not intrinsically available merely because a source file uses those names.

## Discover resources and their dependencies

```js
const { compileCatalog } = require('logostype');

const catalog = compileCatalog({
  package: 'math',
  sources: [{
    filename: 'add.type',
    source: 'tool add = (a: number, b: number): number -> a + b'
  }]
});

console.log(catalog.resources);
```

The catalog is intended for tooling and host integration: it carries declared interfaces, source provenance, identities, and information about resource references. External catalogs can assist resolution across packages. Compile-time diagnostics cover supported, inferable cases; dynamic contracts need host-side checks.

## Compose capabilities

With the optional capability protocol enabled, ordinary CoffeeScript call syntax can express a host-mediated capability reference:

```coffee
user = await identity.user.get 12
```

Named arguments are also documented:

```coffee
result = await identity.query.get named {id: 12, label: "owner"}
```

These examples require the corresponding resources and a configured host. The host owns dispatch, caller identity, visibility, and authorization. A declaration or catalog entry does not grant permission to call a resource.

See [logos-capabilities/v1](docs/logos-capabilities-v1.md) for host integration, call resolution, and the documented response extension protocol.

## Architecture

```mermaid
flowchart LR
    A[LogosType source] --> B[Compiler]
    B --> C[JavaScript]
    B --> D[Declarations and catalog]
    C --> E[Compatible host]
    D --> E
    P[Resource providers] --> E
    E --> F[Authorized consumers]
```

| Layer | Responsibility |
| --- | --- |
| LogosType | Resource syntax, compilation, contract extraction, and catalog generation |
| Provider | Resource-kind contract and integration semantics |
| Host | Resolution, validation, lifecycle coordination, and authorization |
| Consumer | Use of the exposed resource through its contract |

Lógos is the runtime in the [ThinkIac ecosystem](https://github.com/ThinkIac). LogosType compilation does not require it. Other hosts may implement the documented integration protocol.

## Type and schema integration

The language supports typed parameters and returns, including schema field references. Schema sources are supplied to the compiler as text; catalog generation does not require a database connection. Host-specific domain validation and persistence remain outside the compiler.

The `createSchemaCatalog`, `compileCatalog`, and `createCapabilityHost` APIs support the schema and capability workflows. Consult the existing technical documentation for schema composition, field resolution, runtime validators, generation visibility, and contract mismatch diagnostics.

## AI agents and token efficiency

Agents can benefit from compact declarations and structured resource catalogs, while the same abstractions remain useful for human-authored software. Reduced source verbosity may reduce output tokens and redundant edits; it does not establish lower end-to-end costs for every task.

A meaningful benchmark should compare equivalent implementations, verify behavior with the same tests, and report input/output/reasoning tokens where available, retries, cost, and success rate. See the [evaluation agenda](PARADIGM.md#evaluation-agenda).

## Current scope and compatibility

LogosType is evolving. Its resource compiler is separate from the inherited CoffeeScript compilation interfaces. Not every CoffeeScript expression is statically verified by resource analysis; host validation is necessary for dynamic values. Resource publication, network access, persistence, security enforcement, and rollback of external side effects are host/provider responsibilities, not automatic compiler guarantees.

The resource compiler is exposed through `compileResource` and `compileCatalog`. The conventional `compile`, `coffee`, and `cake` interfaces remain part of the CoffeeScript foundation.

## Development

```bash
git clone https://github.com/ThinkIac/LogosType.git
cd LogosType
npm install
npm run test:logostype
npm test
```

## Documentation and license

- [DROP - paradigm proposal](PARADIGM.md)
- [Capability protocol](docs/logos-capabilities-v1.md)
- [Original CoffeeScript documentation](COFFEESCRIPT.md)
- [Contributing](CONTRIBUTING.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [MIT license](LICENSE)

LogosType builds on CoffeeScript 2 by Jeremy Ashkenas and its contributors. Its upstream history, attribution, and MIT license are preserved.
