# DROP

## Declarative Resource-Oriented Programming

**Declare resources. Compose systems.**

Status: Draft proposal v0.1 — open for review and experimentation.

DROP is a proposed programming paradigm in which a resource is the primary unit of software integration and composition. A resource declares a contract and behavior; a provider interprets its kind; a host makes it available under explicit rules; consumers compose systems through the exposed contracts.

DROP Code is the public identity proposed for this programming model. [LogosType](README.md) is its initial language implementation, and Lógos is the runtime in which it is being explored. The paradigm is not defined by a particular syntax, runtime, programming language, or AI model.

## 1. Motivation

Applications frequently express an operation and then repeat aspects of its definition in registration code, validation schemas, service descriptions, documentation, agent tool definitions, and other integration layers. Some duplication is necessary, but duplicated sources of truth can drift.

DROP proposes moving the declaration of a resource and its contract into a shared representation that can be interpreted by providers, tooling, and hosts. It separates application behavior from the machinery that integrates that behavior into a system.

The objective is not to eliminate all infrastructure or imperative code. It is to make the integration boundary explicit, inspectable, and reusable.

## 2. What is a resource?

A DROP resource is a declared software unit with a stable identity within an appropriate scope, a resource kind, a machine-interpretable contract, and semantics defined by a provider. It may expose executable behavior, data, or other capabilities, subject to the model supported by the implementation.

In the current LogosType model, typed executable handlers are the principal concrete example. A data-only resource or a new domain-specific kind is a design possibility, not a promise of a built-in feature.

A resource is not necessarily an object instance, file, HTTP endpoint, or physical asset. It is also not the same as an ownership-constrained linear resource in a language such as Cadence.

## 3. Abstract model

This notation describes the proposed model, not LogosType source syntax or a finalized formal semantics:

```text
R = (identity, kind, signature, metadata, implementation)
P = (kind, metadata-contract, integration-semantics)
H = (resolution, validation, lifecycle, policy, dispatch)
```

- `R` identifies a resource and specifies its externally relevant interface and implementation.
- `P` defines what a kind means, which additional declarations it accepts, and how it participates in an environment.
- `H` resolves declarations and providers, applies contracts and policy, and coordinates integration and invocation.

A catalog `C` is an inspectable representation of the resource interfaces and known relationships within a scope. A consumer references an identity or resolvable name and uses the associated contract. A resolved reference is not necessarily an authorized reference.

The abstract model deliberately separates declaration, activation, and invocation. The act of compiling a resource is not the act of publishing it, and publishing does not imply universal permission to invoke it.

## 4. Core principles

### 4.1 Identity before integration

Resources have identities that can be referenced independently of the registration code or particular handler instance. Resolution must be scoped; ambiguity must not silently choose an arbitrary target. Versioning and compatibility rules should be explicit.

### 4.2 Declarative integration

The declaration expresses the resource's interface, kind, and relevant metadata. The implementation can remain imperative, functional, object-oriented, or a mixture. DROP is declarative at the integration boundary; it does not require all computation to be declarative or pure.

### 4.3 Contracts as first-class information

Contracts should be accessible to tools and hosts independently of invoking the resource. Input, output, and provider-specific metadata constraints should be checked at the earliest sound point. Unknown dynamic values must not be treated as proven valid merely because compilation succeeds.

### 4.4 Extensible resource kinds

Providers define the meaning of resource kinds and their integration behavior. A new kind should not inherently require a new compiler keyword. Provider semantics are explicit dependencies, not automatic powers granted by a declaration.

### 4.5 Discoverability and composition

Resources expose enough structured information for authorized consumers and tooling to find and compose them. Known dependencies and unresolved references should remain inspectable. Discovery must respect visibility boundaries and must not disclose private capabilities indiscriminately.

### 4.6 Host-mediated integration

Hosts own the environment in which resources become available. Providers implement integration-specific effects. Consumers should depend primarily on contracts, not on the provider's registration mechanism or deployment details. Portability requires compatible provider and host semantics; it is a goal, not an unconditional guarantee.

### 4.7 Explicit lifecycle and authority

Activation, replacement, and retirement should follow documented lifecycle rules. The environment should reject incompatible contracts and unauthorized dispatch. A provider must be trusted for its assigned effects; the resource model itself does not sandbox arbitrary JavaScript.

## 5. Example: resource and provider

The following illustrates current LogosType syntax and the separation of responsibilities:

```coffee
tool add = (a: number, b: number): number ->
  @description "Add two numbers"
  a + b
```

The signature and description are available as structured declaration information. The handler implements the operation. The keyword-like identifier `tool` identifies a resource kind rather than an intrinsic ability of the compiler.

An illustrative provider declaration:

```coffee
module tool = (resource) ->
  @tag {ParamDeclaration[]} [params]
  @tag {TypeExpression} returns
  @tag {string} [description]
  integrateTool resource
```

`integrateTool` is intentionally a placeholder for integration code supplied by the provider package. It is not a LogosType API. A compatible host must resolve and activate this provider before the declared tool is exposed.

The resource declares what is available; the provider defines how this kind integrates; the host decides whether it is available to a particular consumer.

## 6. Composition and resolution

In a DROP system, a resource may consume another resource through an identifiable interface. The implementation may resolve a reference during compilation, during host activation, or at invocation, depending on its semantics.

With the optional LogosType capability bridge, this may be expressed as:

```coffee
user = await identity.user.get 12
```

The reference needs a compatible target, a configured host, and authorization. The host can check runtime values against the target's contract. Ordinary local helper functions remain useful and need not be exposed as resources.

A proposed conformance property: replacing an implementation with a contract-compatible alternative should not require changes to consumers that rely exclusively on the stable contract. This does not guarantee equivalent side effects, quality of service, or business semantics; those need their own compatibility criteria.

## 7. Lifecycle and failure semantics

A useful resource model must describe not only successful activation but failure and replacement. Lógos documents a staged lifecycle with preparation, publication, compensation, and disposal. In the proposed DROP model, these responsibilities may be represented as:

```text
Declared -> Resolved -> Validated -> Prepared -> Active -> Retired
                                      | failure
                                      v
                                  Compensating
```

The diagram is conceptual, not a new runtime API. In the LogosType/Lógos documentation the provider hooks are `prepare`, `commit`, `rollback`, and `dispose`.

Preparation should avoid externally visible publication. A failed activation should compensate effects already performed where possible. Disposal should be scoped to the retiring generation. External effects are not universally reversible; if compensation fails, the host needs a documented way to expose the failure. This is not a claim of database-style atomicity across arbitrary external systems.

## 8. Relationship to other approaches

DROP draws on established ideas rather than claiming to have invented resources, contracts, or declarative programming.

| Approach | Relationship to DROP |
| --- | --- |
| Object-oriented programming | Organizes behavior and state around objects; DROP focuses on declared integration units and their availability in a host. Objects can implement resources. |
| Functional programming | Emphasizes functions and composition; DROP adds an explicit resource integration model and does not require purity. |
| Dependency injection | Shares the separation of dependencies from implementations; DROP makes resource kinds, contracts, and discovery part of the proposed model. |
| Service-oriented and component-based architecture | Shares interface-based composition; DROP explores expressing such integration units directly in source declarations, without requiring a network boundary. |
| REST and resource-oriented architecture | Shares resource identity and representations; DROP does not require HTTP, REST constraints, or a uniform set of HTTP methods. |
| Resource-Oriented Computing (NetKernel) | Shares logical resource resolution independent of delivery code; DROP emphasizes typed declarations, provider-defined kinds, and explicit host integration contracts. |
| Resource-oriented languages (Cadence/Move) | Use ownership and linear-style resource constraints to protect assets; DROP's resource abstraction concerns software integration, not mandatory non-copyability. |

These distinctions are design emphases, not proof of novelty or strict incompatibility. Existing paradigms and frameworks can implement many of the same properties. A formal comparison and related-work survey remain open work.

## 9. Humans and AI agents

A resource declaration provides a common interface for human developers, applications, and automated agents. Agents can use catalogs to discover relevant capabilities, inspect signatures, generate calls, or propose new resources. They must still follow access controls, validate outputs, and respect the execution environment.

The ability to derive multiple representations from a shared declaration may reduce repeated authoring and token consumption. Neither compact syntax nor discoverability guarantees fewer errors, lower costs, or better agent performance in every setting.

AI is a beneficiary of DROP, not a prerequisite for it.

## 10. Implementation status

This proposal distinguishes the conceptual model from the current documented implementation.

| Area | Status in the documented LogosType design |
| --- | --- |
| Typed resource declarations and metadata | Documented compiler feature |
| Provider declarations and extensible kinds | Documented feature; integration depends on the host |
| JavaScript and structured catalog generation | Documented compiler APIs |
| Schema references and partial static checks | Documented; dynamic checks may need a host callback |
| Capability calls and named arguments | Documented optional host protocol |
| Lifecycle coordination and authorization | Host/provider responsibilities; Lógos describes a lifecycle protocol |
| Portable conformance suite and formal semantics | Proposed work |
| Generalized resource graph, discovery policy and compatibility guarantees | Proposed work beyond the documented mechanisms |
| Cross-language implementations | Possible future work |

No entry here substitutes for running the implementation's tests or verifying a specific release. See [the capability protocol](docs/logos-capabilities-v1.md) for concrete interface details. Where a protocol document and README disagree, reconcile the documentation with the implementation and tests before asserting support.

## 11. Evaluation agenda

The proposal should be evaluated through observable properties, not only syntax comparisons:

1. **Extensibility:** define a new kind without modifying the compiler and activate it with a compatible host.
2. **Discovery:** recover resource identity, signature, provenance, and known dependencies from declarations without invoking handlers.
3. **Composition:** resolve an inter-package call; reject an ambiguous or incompatible reference with a useful diagnostic.
4. **Authority:** demonstrate that a discoverable but unauthorized capability cannot be invoked through the host.
5. **Lifecycle:** inject failures during activation and verify scoped compensation and replacement behavior, including external-effect limits.
6. **Portability:** run a representative declaration with two compatible host implementations and document semantic differences.
7. **Authoring efficiency:** compare equivalent implementations under identical behavioral tests. Report source size, token counts by category where available, task success, repair attempts, latency, and total cost. Publish prompts, model versions, tokenizer settings, code, and evaluation scripts where permitted.

The benchmark should distinguish source-token savings from actual model billing and should not exclude failed attempts. Results should report sample sizes and uncertainty rather than generalize from a single migrated module.

## 12. Non-goals

DROP does not aim to replace all existing programming paradigms, eliminate integration infrastructure, enforce linear ownership, mandate AI use, or promise compile-time verification of arbitrary JavaScript. It does not inherently require distributed execution, a specific transport, or a particular vendor.

## 13. Related work and references

- [An Introduction to NetKernel — Resource-Oriented Computing](https://www.infoq.com/articles/netkernel-intro/)
- [Cadence language documentation](https://cadence-lang.org/docs/language)
- [Cadence resource semantics](https://cadence-lang.org/docs/language/resources)
- [LogosType](https://github.com/ThinkIac/LogosType)
- [LogosType capability protocol](docs/logos-capabilities-v1.md)
- [CoffeeScript](https://coffeescript.org/)

## 14. Closing statement

A resource describes what a system can offer. A provider defines how a kind of resource participates in an environment. A host governs integration and access. A consumer composes available capabilities into behavior.

**Declare resources. Compose systems.**
