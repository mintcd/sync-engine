import { mountFixture } from "./ui";
import "./style.css";
const root = document.querySelector("#root") ?? document.body.appendChild(document.createElement("main"));
root.setAttribute("data-testid", "pwa-state");
mountFixture(root).catch(error => { root.textContent = `error: ${error.message}`; });
