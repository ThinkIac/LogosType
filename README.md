# LógosType

LógosType é uma linguagem de recursos declarativos baseada em CoffeeScript 2.
O pacote npm chama-se **`logostype`**. O compilador funciona sem importar Lógos;
o host interpreta e valida as declarações e fornece as capacidades.

```bash
npm install ThinkIac/LogosType#main
```

Enquanto este PR estiver aberto, a implementação está na branch:

```bash
npm install ThinkIac/LogosType#feat/declarative-typed-resources
```

## Tudo começa por um módulo

`module` e `type` são aliases completos. Ambos declaram o provedor de um recurso.
O provedor define o contrato dos metadados com `@tag` e recebe cada recurso normalizado.

```coffee
module task = (resource) ->
  @description "Executa tarefas periodicamente"
  @tag {number} interval

  timer = null
  {
    prepare: ->
      throw new Error "Intervalo inválido" unless resource.metadata.interval > 0
    commit: -> timer = setInterval resource.handler, resource.metadata.interval
    rollback: -> clearInterval timer if timer?
    dispose: -> clearInterval timer if timer?
  }

task cacheClean = (): void ->
  @interval 60000
  cache.clear()
```

O host precisa fornecer `cache`, ou o pacote deve importá-lo. O exemplo mostra a
semântica do agendamento, sem criar uma API global de cache.

O Lógos prepara todos os participantes antes de publicar, reverte em ordem inversa
se algo falhar e descarta a geração anterior após a nova publicação. O provedor
precisa implementar compensação de seus próprios efeitos e evitar que o descarte
da geração antiga remova a nova. `prepare` não deve publicar efeitos visíveis.

## Assinaturas e documentação de schema

```prisma
model User {
  # Identificador do Usuário
  ID Int @id
  name String # Nome do Usuário
}
```

```coffee
module tool = (resource) ->
  @tag {ParamDeclaration[]} [params]
  @tag {TypeExpression} returns
  @tag {string} [description]
  # Retorne prepare/commit/rollback/dispose para publicar resource.handler.
  prepararFerramenta resource

tool getUser = (ID: User.ID): User? ->
  @description "Busca um usuário"
  User[ID]

tool updateName = (ID: User.ID, newName: User.name): User ->
  @param newName - Nome escolhido nesta operação
  user = User[ID]
  throw new Error "Usuário não encontrado" unless user?
  user.name = newName
  user
```

`prepararFerramenta` é uma função fornecida pelo pacote do provedor. O compilador
não publica ferramentas por conta própria. O exemplo usa `User.ID` para
referir-se ao campo `ID` do modelo `User`, declarado como `Int`. A validação
dinâmica de tipos de domínio usa o callback `matchesType` fornecido pelo host.

| Componente | `.schema` | `.scriba` | `.prisma` |
| --- | --- | --- | --- |
| LogosType | Texto fornecido ao compilador | Texto fornecido ao compilador | Texto fornecido ao compilador |
| Compositor do Lógos | Fora da descoberta | Fragmento descoberto | Fonte principal ou fragmento descoberto |
| Parser do Scriba | Sem descoberta por extensão | Sem descoberta por extensão | Lê o conteúdo do caminho fornecido pelo host, normalmente o schema composto |

O compositor dá prioridade a `schema.prisma` na raiz sobre campos
conflitantes de fragmentos. Para manter essa precedência, passe o resultado de
`composePackageSchema` ao compilador como
`schemas: [{ filename: composed.outputPath, source: composed.schema }]`.
O compositor de banco deixa arquivos `.schema` fora da descoberta. O catálogo de recursos do Lógos os lê junto dos arquivos `.type`. As três
extensões usam a mesma sintaxe de declarações compatível com Prisma no
LogosType. O Scriba interpreta o subconjunto aceito pelo seu parser.

`createSchemaCatalog([{ filename, source }])` retorna metadados versionados
de modelos, campos, cardinalidade, descrições `///` presentes no texto e chaves
primárias e únicas, inclusive compostas. Fontes diretas com modelos repetidos
geram diagnóstico de conflito. O compositor deve receber primeiro os fragmentos
que precisam ser mesclados.

`compileCatalog` aceita a mesma lista opcional em `schemas`. Assim,
`User.ID` resolve o campo `ID` de `User`. O catálogo preserva a anotação
original e publica o tipo resolvido para validar argumentos e retornos. Escalares
como `Int` usam os tipos JavaScript existentes no compilador (`number` para
`Int`), e tipos de domínio sem mapeamento continuam a cargo de `matchesType`.
A resolução recebe apenas texto e opera sem conexão com banco. O acesso a
registros com `User[ID]` depende da persistência e da autorização do host.

## API do compilador

```js
const { compileResource } = require('logostype');
const result = compileResource(source, { filename: '/packages/demo/index.type' });
// result.js: CommonJS com exports automáticos e source map inline
// result.docs: metadados normalizados por nome do handler
// result.declarations: kind, name, params, returns e linha original
```

## Capacidades sem import

O protocolo opcional [`logos-capabilities/v1`](docs/logos-capabilities-v1.md)
permite ao host fornecer eventos sem acoplar o compilador ao Runtime. A sintaxe
autoral é CoffeeScript comum, como `await identity.user.get 12`; `$` é apenas a
ponte interna do host.

Fluxo: fonte `.type` → assinatura e diretivas → CoffeeScript → JavaScript + declarações
→ host descobre provedores → valida contratos e tipos → prepara → publica.

A API `compile()` e as ferramentas `coffee`/`cake` continuam compilando CoffeeScript
convencional. Use `compileResource()` para a sintaxe LógosType. Os compiladores de
browser existentes continuam sendo os do CoffeeScript.

## Regras da primeira versão

- Declarações no topo do arquivo, com assinatura em uma única linha.
- Todo parâmetro de consumidor tem tipo; todo consumidor declara retorno.
- O argumento `resource` do provedor é o envelope do protocolo, sem anotação obrigatória.
- Provedores declaram contratos via `@tag`; o Lógos exige pelo menos uma tag.
- Diretivas são estáticas, contíguas no início do corpo, e não executam por chamada.
- Nessa posição, `@nome valor` é reservado aos metadados. Para acessar `this`, use `this.nome`.
- Nomes como `tool`, `router`, `task` não são capacidades embutidas. O host exige seus provedores.
- Assinaturas geram `@params` e `@returns`. Não repita essas diretivas no corpo.
- Metadados simples usam literais; `@tag {Tipo} nome` define o contrato do provedor.
- Funções registradas são exportadas automaticamente; auxiliares continuam locais.
- Blocos `###` com `@register` ou `# @register` e exports explícitos continuam aceitos.
- `void` descarta o retorno implícito do CoffeeScript, inclusive quando for Promise.
- Este PR não implementa `on`, `before`, `after` nem notificações automáticas de chamadas.

## Catálogo de recursos

`compileCatalog` recebe as fontes de um pacote e devolve um catálogo versionado.
Cada recurso inclui a identidade canônica, a assinatura e o arquivo e linha da
declaração. As chamadas registram a posição de uso e incluem a identidade do alvo
quando resolvidas no próprio pacote ou em um catálogo fornecido em
`externalCatalogs`. A lista `dependencies` reúne os pacotes externos referenciados
mesmo quando o catálogo deles ainda está indisponível.

O compilador verifica a quantidade de argumentos e incompatibilidades que
consegue demonstrar com literais nas chamadas de capacidade resolvidas. Também
verifica retornos literais e retornos diretos de chamadas de capacidade com
assinatura conhecida. Expressões de tipo desconhecido ficam para a execução.

```js
const { compileCatalog } = require('logostype');

const catalog = compileCatalog({
  package: 'agenda',
  sources: [
    { filename: 'read.type', source: 'query read = (id: number): number -> id' },
  ],
});

const completions = catalog.resources.map(({ identity, origin }) => ({
  label: identity,
  definition: origin,
}));
```

Para validar capacidades em execução, configure o host com um resolvedor de
catálogos. Ele verifica os argumentos antes de despachar e o retorno quando a
chamada termina. A versão do catálogo deve corresponder a
`RESOURCE_CATALOG_VERSION`. O host fornece `matchesType` para tipos de domínio,
como `User.ID`, e deve disponibilizar apenas catálogos da geração ativa
visíveis para o chamador. A autorização do despacho continua a cargo do host.

```js
const { createCapabilityHost } = require('logostype');

const $ = createCapabilityHost({
  package: 'agenda',
  dispatch,
  catalogForPackage: name => activeCatalogs.get(name),
  matchesType: (name, value) => name === 'User.ID' && Number.isInteger(value),
});
```

Com essa configuração, uma referência dinâmica é resolvida pelo catálogo em
execução. Catálogos ausentes ou incompatíveis, referências ambíguas e violações
de assinatura produzem `LOGOS_CONTRACT_MISMATCH`. O catálogo cobre as
declarações tipadas das fontes fornecidas a `compileCatalog`.

## Migrar JavaScript com JSDoc

`logostype-migrate` encontra `@register_*` em JavaScript e gera declarações
`.type`. Quando a entrada ou a saída estruturada está documentada ou pode ser
inferida, gera as declarações de tipo em um `.schema` ao lado do `.type`.

```sh
logostype-migrate ./meu-pacote
logostype-migrate ./packages --workspace --allow-any --require-esm
logostype-migrate ./meu-pacote --out-dir ./migrado --write
```

A prévia é o padrão. `--write` grava os arquivos gerados e preserva o
JavaScript de origem. A saída padrão é `.logostype-migration/` dentro do
pacote ou da pasta analisada. `--workspace` trata cada subdiretório com
`package.json` como um pacote e mantém as saídas separadas. A CLI recusa
sobrescrever arquivos alterados. Um diagnóstico `skip` deixa o comando com
código 1. A prévia e a gravação ainda incluem os recursos convertidos.

### Usar como extensão do Lógos

Instale `logostype` no workspace e adicione esta entrada ao seu
`package.json`. Ela usa a composição de CLI do Lógos sem iniciar o runtime.

```json
{
  "logos": {
    "cli": {
      "untranspile": "logostype/lib/logostype/migration-command.js"
    }
  }
}
```

```sh
logos untranspile meu-pacote
logos untranspile ./packages --workspace --out-dir ./migrado --write
```

### Provedores e compatibilidade

- O migrador reconhece as convenções de `tool`, `router`, `hook`,
  `command`, `predicate`, `middleware`, `response`, `context` e
  `module`. Preserva os metadados da declaração e separa o método do caminho
  em rotas. Instalações legadas de módulos geram recursos `legacyModule`, que
  precisam de um provedor para o contrato `install(container)`.
- Um `module` em um arquivo `.type` do pacote pode declarar o contrato de
  um provedor novo usando `@tag`. Use `--providers` com um arquivo ou
  diretório para fornecer contratos definidos fora do pacote. A CLI verifica
  a presença dos metadados obrigatórios e sinaliza registros sem provedor
  conhecido. A publicação de recursos convertidos depende dos provedores do
  host. Em rotas, revise a origem dos argumentos descritos por `@body`.
- `--contracts` gera schemas para funções comuns exportadas com JSDoc.
  `--kind query` converte esses exports em recursos com `@param` ou `@returns`
  sem registro explícito. Tipos que o migrador não consegue determinar
  aparecem no diagnóstico. `--allow-any` emite `any` nesses pontos para
  revisão.
- Corpos simples são traduzidos para CoffeeScript. Adaptadores para outros
  corpos chamam a exportação JavaScript original por caminho relativo.
  Adaptadores assíncronos de ESM usam `import()`. Use `--require-esm` para
  ESM síncrono em um host que suporta `require()` de ESM, como Node 20.19+
  ou 22.12+, com um grafo de imports sem `await` no topo.

### Inferir contratos a partir de exemplos

Passe `--examples exemplos.json`. As chaves usam o caminho relativo ao
diretório analisado e o nome da função separados por `#`. Em modo workspace,
inclua a pasta do pacote no caminho. Cada caso aceita `args` e um
`output` opcional capturado em um teste:

```json
{
  "src/cats.js#lookup": [
    { "args": [1], "output": { "found": true, "name": "Mimi" } },
    { "args": [2], "output": { "found": false } }
  ]
}
```

Com apenas `args`, a CLI interpreta expressões puras, leituras de dados e
retornos condicionais sobre valores JSON. O avaliador tem acesso apenas às
entradas do exemplo. Para handlers que chamam dependências ou usam sintaxe
fora desse subconjunto, forneça o `output` do seu teste. A CLI registra
quando a saída foi inferida por amostragem para revisão de casos não cobertos.

O catálogo do LogosType resolve referências como `CatsInput.id`. Em execução,
`createCapabilityHost` também valida estruturas `type` presentes no
catálogo de schemas. Provedores que despacham por outra interface podem usar
`createSchemaMatcher(createSchemaCatalog(schemas))`.

## Desenvolvimento

```bash
npm run test:logostype
npm test
```

O compilador CoffeeScript original, seus autores e sua licença MIT são preservados.
Veja [COFFEESCRIPT.md](COFFEESCRIPT.md) e [LICENSE](LICENSE).

### Named capability arguments

Use `named { ... }` to select arguments by the target signature rather than by
position.

```coffee
result = await identity.query.get named {id: 12, label: "owner"}
```

The capability host resolves the active target catalog and orders fields by the
target's declaration. A missing field with a declared default is passed as
`undefined`, allowing the provider to apply its default. Explicitly nullable
returns can include `null` or `undefined`. The catalog checks known fields and
literal types at the call's source location. Dynamic values require runtime
validation before dispatch.

The named object contains functional arguments only. The capability host
supplies the caller independently. The dispatcher owns authorization,
cancellation and tracing.
