/**
 * Stand-in for the WASM parsers in the Jupyter widget's bundle. The widget
 * shows what Python has read and opens no file itself, and a notebook sends the
 * bundle again with every viewer, so the parsers would only weigh it down.
 */
export default function init(): never {
  throw new Error("the Jupyter widget opens no files: Python reads them");
}
