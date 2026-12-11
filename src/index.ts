import { autoinit } from "./autoinit.ts";

// OpenCode v2.4.2's Promise Plugin.define() is an identity function.
// The loader accepts this exact structural { id, setup } contract without a runtime SDK dependency.
type Context = {
  location: { directory: string; project: { directory: string } };
};

export default {
  id: "opencode-codegraph-autoinit",
  setup(ctx: Context) {
    let stopped = false;
    void autoinit({
      root: ctx.location.project.directory,
      directory: ctx.location.directory,
      stopped: () => stopped,
    }).catch(() => console.error("[codegraph-autoinit] unexpected initialization failure"));
    // Prevent a not-yet-started init on unload. A running child keeps the
    // lock until it exits; never release a writer's lock on plugin reload.
    return () => { stopped = true; };
  },
};
