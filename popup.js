const convertButton = document.getElementById("convertButton");
const statusElement = document.getElementById("status");
const pageTitleElement = document.getElementById("pageTitle");

let activeTabId = null;

init();

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id ?? null;
  pageTitleElement.textContent = tab?.title?.trim() || "Current tab";

  convertButton.addEventListener("click", async () => {
    if (!activeTabId) {
      setStatus("No active tab found.", "error");
      return;
    }

    setBusy(true);
    setStatus("Extracting content...");

    try {
      const response = await chrome.runtime.sendMessage({
        type: "convert-tab-to-epub",
        tabId: activeTabId
      });

      if (!response?.ok) {
        throw new Error(response?.error || "Conversion failed.");
      }

      setStatus(`Saved as ${response.filename}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Conversion failed.", "error");
    } finally {
      setBusy(false);
    }
  });
}

function setBusy(isBusy) {
  convertButton.disabled = isBusy;
  convertButton.textContent = isBusy ? "Downloading..." : "Download EPUB";
}

function setStatus(message, state = "info") {
  statusElement.textContent = message;
  statusElement.dataset.state = state;
}
