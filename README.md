# Santa Call

A private Windows PC app for a pretend video call from Santa. The app shows an animated portrait and opens with “Hello there children. What would you like for Christmas?” Santa speaks using a voice installed on your PC. The microphone opens after each spoken reply and closes during Santa’s turn. The browser may require one click before it plays the greeting.

## First call

1. Extract the ZIP. Install [Python 3](https://www.python.org/downloads/windows/) and current desktop [Google Chrome](https://www.google.com/chrome/) if needed.
2. Open **Start Santa.cmd**. It opens Chrome if Chrome is installed in a standard Windows location. If needed, open **http://127.0.0.1:8765** in Chrome yourself.
3. Open **For grown-ups → Set up offline microphone**. Chrome may need internet access for the initial English speech-pack download. When it’s ready, close the panel and click **Start call**. Allow access to your microphone when Chrome asks.
4. Say a wish or ask a question. If Santa times out while waiting for an answer, click **Talk to Santa** to reopen the mic. You can also type a reply. **End call** clears the conversation and stops the microphone.

If Chrome can’t offer offline speech on your PC, the keyboard still works. If Santa appears without sound, check the volume, install an English speech voice in Windows Settings, reopen Chrome, and choose that voice in **For grown-ups**. The voice and its expressiveness depend on the voices installed on your PC. An adult should try a call before the kids use it.

## Open-ended conversation

Install [Ollama for Windows](https://ollama.com/download/windows), launch it and run this once in a terminal.

```sh
ollama pull gemma3:4b
```

That model download is about 3.4 GB. Open **For grown-ups** to see whether Santa can reach it. The first answer can take longer while Ollama loads the model. If the PC struggles with the 4B model, use the smaller model. Run the following in Command Prompt from the extracted folder.

```bat
ollama pull gemma3:1b
set SANTA_MODEL=gemma3:1b
"Start Santa.cmd"
```

Without a reachable model, **Storybook mode** can answer common Santa questions from the included notes and recall recent wishes. The Ollama model generates open-ended answers by combining the conversation with up to three relevant notes selected by matching keywords. Both modes keep up to four previous exchanges in memory for the current call. No subscription, API key, or cloud speech processing is required by this app.

## Add Santa facts

Edit **family-notes.json** in a text editor. Replace the empty array with notes in this format. Use aliases a child might actually say. Leave the file as `[]` if you want generic Santa.

```json
[
  {
    "keywords": ["our dog", "dog", "stormy"],
    "fact": "Stormy is a black Labradoodle. Santa can ask whether Stormy likes the snow."
  }
]
```

**north-pole-notes.json** contains the default Christmas lore. Notes are read on each turn. Keep the file to simple, parent-approved facts and save it as UTF-8. The app listens only on the computer itself and saves no chat or audio files.

## Use the TV

Plug the PC into the TV with HDMI, display the Chrome window on the TV and select **Full screen** in the app. Set the TV as Windows’ sound output and keep the PC or a USB microphone as the input. On a Google TV with Cast, you can also try casting the Chrome tab and leaving the microphone connected to the PC. This package is the PC version.

## Run from a terminal

On any PC with Python 3, run `python santa.py` from this folder. Use `--no-browser` to suppress automatic launch or `--port 8766` if the normal port is occupied.
