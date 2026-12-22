import { createRoot } from "react-dom/client";
import { z } from "zod";
import { RequestWindow } from "../../ui/RequestWindow.tsx";
import { ready } from "../../i18n/index.ts";
import "../../ui/style.css";

await ready;
const root = document.getElementById("root");
if (!root) throw new Error("The Enarro page is missing its root element.");
const requestId = z.uuid().safeParse(new URLSearchParams(location.search).get("id")).data;
createRoot(root).render(<RequestWindow requestId={requestId} />);
