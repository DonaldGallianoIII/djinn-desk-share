# Code standards

## Naming

```javascript
let playerHealth = 100          // variables and functions: camelCase
function calculateDamage() { }

const MAX_HEALTH = 100          // fixed constants: SCREAMING_SNAKE_CASE

const CONFIG = {                // tunable values: PascalCase keys
  MoveSpeed: 200,
  SpawnRate: 2.0,
}

function _processInternal() { } // private: underscore prefix
function createPlayer(options)  // factories: createXxx
function handleClick(event)     // handlers: handleXxx
let isRunning = false           // booleans: is/has/can prefix
```

## File naming

Lowercase with hyphens, everywhere.

```
player-controller.js    yes
ui-manager.js           yes
PlayerController.js     no
uiManager.js            no
```

Python modules are the documented exception and use underscores, because
hyphens are not importable.

## CONFIG vs const

The split is about who might change the value, not about whether it changes.

```javascript
// CONFIG: a designer or a product owner might reasonably tune this.
// Give it a comment saying what it affects.
const CONFIG = {
  MoveSpeed: 200,       // pixels per second at full input
  MaxRowsPerPage: 50,   // rows in one page of the invoice table
}

// const: a fixed identifier or a physical constant. Nobody tunes these.
const STATE_IDLE = 'idle'
const EVENT_ITEM_COLLECTED = 'itemCollected'
const SECONDS_PER_MINUTE = 60
```

**No magic numbers in logic.** A bare number in a conditional or a calculation
is a number nobody can find later. Name it.

## Structure

- **No globals.** State lives in a module or is passed explicitly.
- **Content is data, not code.** Copy, config, tunables, and content live in
  JSON or YAML. The base app is structured as the first consumer of its
  own data format.
- **The renderer is a projection.** It draws state. It never mutates state.
- **Cleanup on teardown.** Whatever a module creates, it releases: DOM nodes,
  listeners, timers, observers, pool slots. Every retained reference has a
  stated release point.

## Determinism (simulation and replay code)

An optional section. It applies where output needs to be reproducible:
simulations, games, generated test data, replayed traces, anything a test
compares against a recorded result.

- Seeded RNG, one generator per run, never `Math.random()` in logic
- No wall-clock reads inside logic
- Fixed timestep for simulation
- Integer or fixed-point math where drift would accumulate

The test is whether the same input next month gives the same output. A
regenerated fixture, a replayed trace, and a rebuilt report all depend on
this.

## Small numbers

Keep numbers legible. Counts, indices, scores, tiers: single and double digits
wherever the domain allows. A number a person cannot hold in their head is a
number they cannot sanity check, and inflation never makes a design clearer.

## Self-verification before delivering code

- [ ] Every function referenced is defined
- [ ] Every import matches an actual filename
- [ ] Event names match between emit and listen
- [ ] Every CONFIG key used is defined
- [ ] No globals introduced
- [ ] Teardown releases what setup created
- [ ] Doc blocks updated if behavior changed
- [ ] It was actually run, not just written
