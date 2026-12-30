import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Api = {
  on(
    name: "resources_discover",
    handler: (event: { cwd: string; reason: "startup" | "reload" }) => { skillPaths?: string[] },
  ): void;
};

const here = dirname(fileURLToPath(import.meta.url));

export default function setup(api: Api): void {
  api.on("resources_discover", () => ({ skillPaths: [join(here, "skills", "rezong-mode")] }));
}
