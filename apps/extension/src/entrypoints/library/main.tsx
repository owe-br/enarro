import { createRoot } from "react-dom/client";
import { App } from "../../ui/App.tsx";
import { ready } from "../../i18n/index.ts";
import "../../ui/style.css";

await ready;
const root = document.getElementById("root");
if (!root) throw new Error("The Enarro page is missing its root element.");
createRoot(root).render(<App surface="library" />);
