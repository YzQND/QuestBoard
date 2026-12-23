"""Run a worktree's legacy Python MCP client with its assigned loopback port.

Called by the agent, under its normal workspace permissions. No edits to
tracked scripts, project settings, network libraries or the parent shell.
"""
import importlib.machinery as machinery
import os
from pathlib import Path
import runpy
import sys


def main():
    root = Path.cwd().resolve()
    port = os.environ.get("QB_MCP_PORT", "")
    if (not port.isdecimal() or not 3001 <= int(port) <= 65535
            or port != os.environ.get("MCP_NATIVE_PORT")
            or not root.name.startswith("job-") or not root.parent.name.startswith(".qb-")
            or not (root / ".git").is_file()):
        raise SystemExit("Run in the assigned UE worktree with this turn's MCP port.")
    if len(sys.argv) < 2:
        raise SystemExit("Supply the workspace-relative Python script and its arguments.")
    entry = Path(sys.argv[1]).resolve(strict=True)
    tools = root / "tools"
    if not entry.is_relative_to(tools) or entry.suffix != ".py":
        raise SystemExit("Expected a Python entry point under this worktree's tools directory.")

    # Some existing clients import the same editor_session helper indirectly.
    # Adapt only their specific legacy endpoint literals, in this process.
    clients = {tools / "ue_mcp.py", tools / "animation/build_yili_animblueprint.py"}
    qa = tools / "qa/qa_editor.py"
    targets = clients | {qa}

    class Loader(machinery.SourceFileLoader):
        def get_code(self, fullname):
            source = Path(self.path).read_text(encoding="utf-8-sig")
            if Path(self.path).resolve() == qa:
                source = source.replace("('127.0.0.1', 3000)", "('127.0.0.1', " + port + ")")
                source = source.replace("Port 3000 is serving", "Port " + port + " is serving")
            else:
                source = source.replace("http://127.0.0.1:3000/mcp", "http://127.0.0.1:" + port + "/mcp")
            if "127.0.0.1:3000" in source or ("127.0.0.1" in source and "3000" in source):
                raise SystemExit("Unrecognized fixed MCP endpoint. Check the workspace client.")
            return compile(source, self.path, "exec")

    class ClientFinder:
        @staticmethod
        def find_spec(fullname, path=None, target=None):
            if fullname.rsplit(".", 1)[-1] not in {"ue_mcp", "qa_editor", "build_yili_animblueprint"}:
                return None
            spec = machinery.PathFinder.find_spec(fullname, path)
            if spec and spec.origin and Path(spec.origin).resolve() in targets:
                spec.loader = Loader(fullname, spec.origin)
                return spec

    sys.dont_write_bytecode = True
    sys.argv = [str(entry), *sys.argv[2:]]
    sys.path.insert(0, str(entry.parent))
    sys.meta_path.insert(0, ClientFinder)
    if entry in targets:
        code = Loader("__main__", str(entry)).get_code("__main__")
        exec(code, {"__name__": "__main__", "__file__": str(entry)})
    else:
        runpy.run_path(str(entry), run_name="__main__")


if __name__ == "__main__":
    main()
