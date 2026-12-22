import { createRoot } from "react-dom/client";
import { DisplayCapture } from "../../ui/DisplayCapture.tsx";
import { ready } from "../../i18n/index.ts";
import "../../ui/style.css";

await ready;
const root = document.getElementById("root");
if (!root) throw new Error("The Enarro page is missing its root element.");
createRoot(root).render(<DisplayCapture />);
