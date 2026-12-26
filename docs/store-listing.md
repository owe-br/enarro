# Chrome Web Store listing

The texts and answers for the store's dashboard. Sending a version to review is done by hand.

The store has 0.4.1 since 2026-12-26. Its privacy policy link still has the old address, https://enarro.app/en/privacy, which redirects until enarro.app expires on 2027-10-25. Change it when you send the next version.

The first submission was rejected on 2026-12-20 for keyword spam: the descriptions listed AI providers by name. The descriptions below name none. Keep it that way in the dashboard. The short description comes from the package (`apps/extension/public/_locales`).

Package: the `enarro-<version>-chrome.zip` file on the [latest release](https://github.com/owe-br/enarro/releases/latest).

## Identity

| Field          | Value                                |
| -------------- | ------------------------------------ |
| Name           | Enarro                               |
| Extension ID   | eaacffipoingejpojffdiifkkgffbaib     |
| Homepage       | https://enarro.owe.com.br/en         |
| Privacy policy | https://enarro.owe.com.br/en/privacy |
| Terms          | https://enarro.owe.com.br/en/terms   |
| Support URL    | https://enarro.owe.com.br/en/privacy |
| Support email  | contato@openwings.com.br             |
| Operator       | OPENWINGS AUTOMACAO COMERCIAL LTDA.  |
| CNPJ           | 63.852.648/0001-06                   |

Store descriptions are plain text, not Markdown.

## Single purpose

```text
Record videos that show how software works: describe the video, let AI plan it and use the browser with your approval while Enarro records, or record by hand. Then add captions or voice-over and download the file.
```

## English

```text
Say what the video should show, in your own words. An AI agent asks a short question if something is unclear, then shows you a plan: the steps in order and the sites it will open. Ask for any change.

Approve the plan and the agent does the steps in your browser while Enarro records the tab. When the video needs the address bar, record a screen or window. Keep any step for yourself. The agent hands you the browser for two-factor codes and CAPTCHAs, and you can take over or stop at any moment.

Waiting for an app review that asks for a video? Pick the template for that review. It tells you what the reviewers want to see, what to have ready and what to check before you send the video. There are templates for product tours, how-to videos, release demos and bug reports too. The reviewers make their own decision, so watch the video before you send it.

You get an MP4 (WebM when the browser can't make MP4), captions and a written guide in the video's language. Add voice-over line by line, from your own audio or with a voice from the provider you choose.

Enarro is free and open source, and needs no account. You connect your own AI: a free key is enough to start, and the panel shows where to create it. You can also use a model that runs on your computer. If your provider charges for its use, it bills you directly.

Rather do the clicking? Record a tab or your screen without AI, and make that the default if you like.

AI apps on your computer can ask Enarro for a video too, once you turn that on in Settings.

Videos stay in this browser until you download or delete them.
```

## Brazilian Portuguese

```text
Diga com suas palavras o que o vídeo precisa mostrar. Um agente de IA faz uma pergunta curta se algo não estiver claro e apresenta um plano: os passos em ordem e os sites que vai abrir. Peça a mudança que quiser.

Aprove o plano e o agente faz os passos no seu navegador enquanto o Enarro grava a aba. Quando o vídeo precisa da barra de endereço, grave uma tela ou janela. Se preferir, fique com alguns passos para você. O agente passa o navegador para você nos códigos de verificação e nos CAPTCHAs, e você pode assumir o controle ou parar quando quiser.

Seu app está em uma análise que pede vídeo? Escolha o modelo dessa análise. Ele diz o que os revisores querem ver, o que deixar pronto e o que conferir antes de enviar. Também há modelos para apresentar um produto, ensinar uma tarefa, mostrar uma novidade e relatar um bug. Quem decide são os revisores, então assista ao vídeo antes de enviar.

Você recebe um MP4 (ou WebM, quando o navegador não gera MP4), legendas e um guia escrito no idioma do vídeo. Adicione narração frase por frase, com seu próprio áudio ou com uma voz do provedor que você escolher.

O Enarro é gratuito, tem código aberto e não pede conta. Você conecta a sua própria IA: uma chave gratuita basta para começar, e o painel mostra onde criar. Também dá para usar um modelo que roda no seu computador. Se o provedor cobrar pelo uso, a cobrança vai direto para você.

Prefere clicar você mesmo? Grave uma aba ou a tela sem IA e, se quiser, deixe isso como padrão.

Os apps de IA do seu computador também podem pedir vídeos ao Enarro, depois que você ativar essa opção nas Configurações.

Os vídeos ficam neste navegador até você baixar ou excluir.
```

## Spanish

```text
Di con tus palabras qué debe mostrar el vídeo. Un agente de IA te hace una pregunta breve si algo no está claro y te enseña un plan: los pasos en orden y los sitios que abrirá. Pide los cambios que quieras.

Aprueba el plan y el agente hace los pasos en tu navegador mientras Enarro graba la pestaña. Si el vídeo necesita la barra de direcciones, graba una pantalla o una ventana. Puedes quedarte con los pasos que quieras. El agente te pasa el navegador para los códigos de verificación y los CAPTCHA, y puedes tomar el control o detenerlo en cualquier momento.

¿Tu app espera una revisión que pide un vídeo? Elige la plantilla de esa revisión. Te dice qué quieren ver los revisores, qué tener listo y qué comprobar antes de enviarlo. También hay plantillas para presentar un producto, enseñar una tarea, mostrar una novedad e informar de un error. La decisión es de los revisores, así que mira el vídeo antes de enviarlo.

Obtienes un MP4 (o WebM, si el navegador no puede crear MP4), subtítulos y una guía escrita en el idioma del vídeo. Añade narración frase a frase, con tu propio audio o con una voz del proveedor que elijas.

Enarro es gratis, de código abierto y no necesita cuenta. Conectas tu propia IA: una clave gratuita basta para empezar, y el panel te muestra dónde crearla. También puedes usar un modelo que funcione en tu ordenador. Si tu proveedor cobra por el uso, te lo cobra directamente a ti.

¿Prefieres hacer los clics? Graba una pestaña o la pantalla sin IA y, si quieres, déjalo como opción predeterminada.

Las apps de IA de tu ordenador también pueden pedirle vídeos a Enarro, cuando actives esa opción en Ajustes.

Los vídeos se quedan en este navegador hasta que los descargues o los elimines.
```

## Permission justifications

These match `apps/extension/wxt.config.ts`.

- `tabCapture`: record the tab the person picked with the toolbar button.
- `offscreen`: keep recording, video export and voice requests running when the panel or the editor closes.
- `storage` and `unlimitedStorage`: keep videos, action logs, settings and voice-over on the device. A video can be larger than the ordinary quota.
- `sidePanel`: hold the chat, the plan, takeover and the recording controls beside the website.
- `activeTab`, `tabs` and `scripting`: tie the recording and the browser actions to the chosen tab, and read and fill pages on the plan's sites. During a sign-in with an AI plan, `tabs` also reads the address of the one sign-in tab Enarro opened, to take the one-time code and close it.
- `debugger`: send clicks and typing to the tab of a recording the person approved. Chrome's debugging notice stays visible. When an AI app starts a recording and Chrome doesn't allow tab capture without a click, the frames of the same session make the video.
- `alarms`: keep the local MCP bridge connected while the person has it on. Cleared when it is off.
- `notifications`: tell the person that an AI app started a recording or that a recording waits for them.
- `declarativeNetRequestWithHostAccess`: set the headers some AI providers need, only on the extension's own requests to them: no `Origin` or `Referer` for the providers in Enarro's list and for Ollama on this computer, and the User-Agent that the Google Antigravity and OpenCode hosts expect. Websites, the person's tabs and an address the person typed keep their headers.
- Optional `https://*/*` and `http://*/*`: asked for one site at a time, when the person starts a plan on it or saves a provider. Installing grants none.
- Optional `webNavigation`: asked when the person presses Start on a plan that may open tabs. It identifies the exact tab a click opened, so the recording can follow it. Enarro doesn't read browsing history.

## Data usage

Check these categories in the dashboard:

- Personally identifiable information: the account name or email the person types for a site, and saved instructions.
- Authentication information: AI and voice keys, plan sign-in tokens and saved website passwords, in the extension's storage.
- Web history: addresses and titles of the pages a run opens, kept with the run on the device.
- User activity: the clicks, typing and scrolls of a run, kept in its action log.
- Website content: page text and control names read for a run, and the recorded video.

Leave Health, Financial and payment, Personal communications and Location unchecked. A page or video the person chooses can contain any of them by chance, and the privacy policy says so.

What leaves the device, always to a provider the person chose:

- To the AI: messages, saved instructions, the plan's sites, and the address, text, control names and sometimes pictures of the pages it works on. Never the recorded video or a password.
- To the voice provider: the words of each line and the chosen voice.
- To an AI app the person connected on the same computer: the plan, the progress and the video it asked for.

Enarro has no server and receives none of this. It doesn't sell data or use it for anything but making the video, so all three certifications are true.

All the code is in the package. There is no remote script loader. When the agent checks a page, a model can write a short script that runs in that page through Chrome's debugger, on the plan's sites only and never while a password field holds a value. It never runs in the extension. Say so in the remote code answer.

## Notes for the reviewer

```text
No account is needed.

Without AI: open https://example.com, click Enarro, choose "Record without AI", then "Record this tab". Use the page and press Stop. Play and download the video.

With a screen or window: choose that option, press "Start sharing" and pick what to share. Keep that page open while it records.

With AI: open https://example.com, click Enarro and paste a Google AI Studio key (creating one is free, and the panel links to the page). Type: "Show the heading here, then open example.org and show its heading." Answer any question, read the plan, press Start and allow the sites Chrome asks about.
```

## Before sending

- [ ] Run the whole flow by hand in the packaged build with a real key.
- [ ] Make the screenshots again (`bun run ext:shots`) and look at them.
- [ ] Update the addresses (homepage, privacy policy, support), the descriptions, the privacy answers and the reviewer notes in the dashboard.
- [ ] Check that the privacy policy on enarro.owe.com.br is the one in this version.
- [ ] Upload the zip and send it to review.
