# GPU and canvas (javascript)

**GPU resources are never garbage collected.** Textures, meshes, and
materials need an explicit dispose. Shared resources disposed through a
parent's recursive dispose kill siblings that still use them. Prevention:
dispose what you created; pass the non-recursive flag for materials managed
elsewhere. A check that can refuse, run after a renderer or scene is built,
leaks the half-built owner unless the refusal path disposes it too.
Detection: a `throw` or early return between `new WebGLRenderer` (or a
scene builder) and the point where the owner is stored for dispose.
Tier when hit: MEDIUM. GPU memory leaked per build and per refusal, bounded
by how often a scene is built.

**preserveDrawingBuffer on a WebGL canvas.** A silent VRAM leak that crashes
systems. Prevention: never set it unless the canvas itself is read back.
Tier when hit: HIGH. It crashed the system, and the leak has no bound.

**Command buffer accumulation.** Repeated texture or buffer uploads without a
flush grow GPU process memory, invisible to JavaScript profiling.
Tier when hit: MEDIUM. GPU process memory grew where no profiler showed it;
no crash was recorded.

**A bare canvas in a CSS grid.** Locks its aspect ratio from the width and
height attributes. Prevention: wrap it.
Tier when hit: LOW. A layout defect.

**Large export canvases retained.** A letter page at 600 DPI is about 135 MB
of RGBA. Two retained is a crashed tab. Prevention: create, encode, and
release inside one function; set width and height to zero before dropping
the reference; a leak test that runs twenty cycles with an injected registry
and asserts zero live canvases after each.
Tier when hit: MEDIUM. It crashed the tab, not the machine, at two exports.
