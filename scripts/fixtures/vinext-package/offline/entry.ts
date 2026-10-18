import { mountFixture } from "./ui";
const root = document.querySelector("#root") ?? document.body.appendChild(document.createElement("main"));
root.setAttribute("data-testid", "package-state");
mountFixture(root).catch(error => { root.textContent = `error: ${error.message}`; });
