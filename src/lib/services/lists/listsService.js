import {
  listsStore,
  activeList,
  getItemDedupeKey,
  LIST_COLOR_PRESETS,
} from "./listsStore";
import { parseParentWithSteps } from "./listTextFormat.js";
import { get } from "svelte/store";

// "Blue List", "Pink List", … — a list still wearing one of these has never
// been named by anyone, so ZipList may name it. The moment someone types
// their own name, the app stops touching it.
const DEFAULT_LIST_NAMES = new Set(
  LIST_COLOR_PRESETS.map((preset) => preset.defaultName),
);

/**
 * Lists Service
 *
 * Provides a high-level interface for interacting with lists
 * and processing voice commands to manipulate lists.
 */
export class ListsService {
  constructor() {
    // Initialize the store
    if (typeof window !== "undefined") {
      // Wait for next tick to ensure browser environment is fully ready
      setTimeout(() => {
        listsStore.initialize();
      }, 0);
    }
  }

  _announceListNotice(result, listId = null) {
    if (
      typeof window !== "undefined" &&
      result?.message &&
      (result.ok ||
        result.reason?.startsWith("max-") ||
        result.skippedCount > 0)
    ) {
      window.dispatchEvent(
        new CustomEvent("ziplist-list-notice", {
          detail: {
            message: result.message,
            success: !!result.ok,
            ...(listId ? { listId } : {}),
          },
        }),
      );
    }
  }

  /**
   * Process a transcription result and update lists accordingly.
   * Returns what actually changed so the recorder and UI stay truthful.
   * @param {Object} transcriptionResult - The result from transcription service
   */
  processTranscription(transcriptionResult) {
    const summary = {
      targetListId: transcriptionResult?.targetListId || null,
      addedCount: 0,
      reopenedCount: 0,
      completedCount: 0,
      skippedCount: 0,
      renamedTo: "",
      createdList: false,
      commandsApplied: 0,
      addedTags: [],
    };
    if (!transcriptionResult) return summary;

    const { items, commands, complete, suggestedTitle, targetListId } =
      transcriptionResult;
    const resolvedListId = targetListId || get(listsStore).activeListId;
    summary.targetListId = resolvedListId;

    // Process commands first. A command that mutated the list counts as a real
    // change — otherwise a "clear the list" take is reported as an empty one
    // and re-arms a destructive retry.
    if (commands && commands.length > 0) {
      for (const command of commands) {
        if (this._processCommand(command, resolvedListId)) {
          summary.commandsApplied += 1;
          if (command?.command === "CREATE_LIST") {
            summary.createdList = true;
          }
        }
      }
    }

    // Tick off items the user said they've completed
    if (complete && complete.length > 0) {
      summary.completedCount = this._completeItemsByText(
        complete,
        resolvedListId,
      );
    }

    // An item completed in this same take must not be re-added/reopened just
    // because the model also echoed it in `items`.
    let itemsToAdd = Array.isArray(items) ? items : [];
    if (complete?.length && itemsToAdd.length > 0) {
      const completedKeys = new Set(
        complete.map((text) => getItemDedupeKey(text)).filter(Boolean),
      );
      itemsToAdd = itemsToAdd.filter(
        (text) => !completedKeys.has(getItemDedupeKey(text)),
      );
    }

    // Add any new items (or reopen checked ones) on the active list
    let addResult = null;
    if (itemsToAdd.length > 0) {
      addResult = this._addItemsToActiveList(itemsToAdd, resolvedListId, {
        announce: false,
      });
      summary.addedCount = addResult?.addedCount || 0;
      summary.reopenedCount = addResult?.reopenedCount || 0;
      summary.skippedCount = addResult?.skippedCount || 0;
      summary.addedTags = Array.isArray(addResult?.addedTags)
        ? addResult.addedTags
        : [];
      if (summary.addedCount + summary.reopenedCount > 0) {
        summary.renamedTo = this._applySuggestedTitle(
          suggestedTitle,
          resolvedListId,
        );
      }
    }

    this._announceVoiceSummary(summary, addResult);
    return summary;
  }

  _announceVoiceSummary(summary, addResult) {
    const {
      targetListId,
      addedCount,
      reopenedCount,
      completedCount,
      skippedCount,
      renamedTo,
    } = summary;
    const totalAdded = addedCount + reopenedCount;

    if (
      addResult?.message &&
      addResult.message.startsWith("List has ") &&
      totalAdded > 0
    ) {
      this._announceListNotice(
        { ok: true, message: addResult.message },
        targetListId,
      );
      return;
    }

    let message = "";
    let ok = true;

    if (totalAdded > 0 && completedCount > 0) {
      message = `Added ${totalAdded} · ticked ${completedCount}`;
    } else if (addedCount > 0 && reopenedCount > 0) {
      message = `Added ${addedCount} · ${reopenedCount} back on list`;
    } else if (addedCount > 0) {
      if (skippedCount > 0) {
        message = `Added ${addedCount} · ${skippedCount} already here`;
      } else if (renamedTo) {
        message = `${renamedTo} · added ${addedCount}`;
      } else {
        message = `Added ${addedCount} ${addedCount === 1 ? "item" : "items"}`;
      }
    } else if (reopenedCount > 0) {
      message =
        reopenedCount === 1
          ? "Back on the list"
          : `${reopenedCount} back on the list`;
    } else if (completedCount > 0) {
      message = `Ticked off ${completedCount} ${completedCount === 1 ? "item" : "items"}`;
    } else if (skippedCount > 0) {
      ok = false;
      message = "Already on this list";
    }

    if (message) {
      this._announceListNotice({ ok, message, skippedCount }, targetListId);
    }
  }

  /**
   * Name an unnamed list after what just went into it. Only ever touches a
   * list still wearing its factory name — someone else's chosen name is
   * theirs, and a rename they didn't ask for is the app overstepping.
   * @param {string} suggestedTitle - One or two words from the model
   * @param {string} [listId] - Optional target list ID
   * @returns {string} Applied title, or "" if unchanged
   * @private
   */
  _applySuggestedTitle(suggestedTitle, listId = null) {
    if (!suggestedTitle) return "";

    const state = get(listsStore);
    const targetListId = listId || state.activeListId;
    const targetList = state.lists.find((list) => list.id === targetListId);

    if (!targetList || !DEFAULT_LIST_NAMES.has(targetList.name)) return "";
    if (DEFAULT_LIST_NAMES.has(suggestedTitle)) return "";

    listsStore.renameList(suggestedTitle, targetListId);
    return suggestedTitle;
  }

  /**
   * Mark items as complete by matching their text against the active list.
   * Uses case-insensitive exact match then falls back to substring match.
   * @param {string[]} completedTexts - Item texts Gemini identified as done
   * @param {string} [listId] - Optional target list ID
   * @returns {number} Number of items actually ticked off
   * @private
   */
  _completeItemsByText(completedTexts, listId = null) {
    const state = get(listsStore);
    const targetListId = listId || state.activeListId;
    const activeList = state.lists.find((l) => l.id === targetListId);
    if (!activeList) return 0;

    const normalize = (text) => getItemDedupeKey(text);
    const completedItemIds = new Set();

    for (const completedText of completedTexts) {
      const needle = normalize(completedText);
      if (!needle) continue;

      const uncheckedItems = activeList.items.filter(
        (item) =>
          !item.checked &&
          !completedItemIds.has(item.id) &&
          !String(item.id || "").startsWith("starter-") &&
          typeof item.text === "string" &&
          !/^(?:##\s*|(?:\u2192|->)\s+)/.test(item.text.trim()) &&
          item.text.trim() !== "---",
      );
      const exactMatch = uncheckedItems.find(
        (item) => normalize(item.text) === needle,
      );
      const substringMatches = uncheckedItems.filter((item) => {
        const haystack = normalize(item.text);
        return haystack.includes(needle) || needle.includes(haystack);
      });
      const substringMatch =
        substringMatches.length === 1 ? substringMatches[0] : null;
      const match = exactMatch || substringMatch;

      if (match) {
        completedItemIds.add(match.id);
        listsStore.toggleItem(match.id, targetListId);
      }
    }

    return completedItemIds.size;
  }

  /**
   * Process a specific list command
   * @param {Object} command - Command object from listParser
   * @private
   */
  _processCommand(command, targetListId = null) {
    if (!command || !command.command) return false;

    switch (command.command) {
      case "CREATE_LIST": {
        // Extract list name from parameters or use default
        const listName =
          command.params && command.params.length > 0 ? command.params[0] : "";
        const res = this.createList(listName);
        this._announceListNotice(res, res?.listId || targetListId);
        return Boolean(res?.ok);
      }

      case "CLEAR_LIST":
        this.clearActiveList(targetListId);
        this._announceListNotice(
          { ok: true, message: "List cleared" },
          targetListId,
        );
        return true;

      case "REMOVE_LAST_ITEM":
        if (this.removeLastItem(targetListId)) {
          this._announceListNotice(
            { ok: true, message: "Last item removed" },
            targetListId,
          );
          return true;
        }
        return false;

      case "ADD_ITEM":
        // This is handled by the item processing directly
        return false;

      // Add future command handlers here
      default:
        return false;
    }
  }

  /**
   * Get all available lists
   * @returns {Array} Array of list objects
   */
  getAllLists() {
    return get(listsStore).lists;
  }

  /**
   * Create a new list
   * @param {string} name - Name for the new list
   */
  createList(name = "") {
    return listsStore.addList(name);
  }

  /**
   * Add a predefined list (used for importing shared lists)
   * @param {Object} list - Complete list object to add
   * @returns {string} The ID of the newly added list
   */
  addList(list) {
    if (!list || !list.name) {
      throw new Error("Invalid list object");
    }

    // Create a new list with the properties from the shared list
    const name = list.name;
    const createResult = listsStore.addList(name);
    if (!createResult.ok) {
      throw new Error(createResult.message || "Could not import list");
    }

    // Get the newly created list
    const state = get(listsStore);
    const newListId = createResult.listId || state.activeListId;

    // Add all the items. addItems accepts {text, checked, tags} objects, so
    // ticked state and tags survive in one call — the old text-then-toggle
    // pass dropped tags and could misalign with addItems' dedupe.
    if (list.items && list.items.length > 0) {
      listsStore.addItems(
        list.items.map(({ text, checked, tags, subItems }) => ({
          text,
          checked,
          tags,
          ...(Array.isArray(subItems) && subItems.length ? { subItems } : {}),
        })),
        newListId,
      );
    }

    return newListId;
  }

  /**
   * Set a list as the active list
   * @param {string} listId - ID of the list to activate
   */
  setActiveList(listId) {
    listsStore.setActiveList(listId);
  }

  /**
   * Get the currently active list
   * @returns {Object|null} The active list object or null
   */
  getActiveList() {
    return get(activeList);
  }

  /**
   * Add multiple items to the active list
   * @param {Array<string>} items - Array of item text strings
   * @private
   */
  _addItemsToActiveList(items, listId = null, { announce = true } = {}) {
    const expanded = (items || []).map((entry) => {
      if (typeof entry === "string") {
        const nested = parseParentWithSteps(entry);
        if (nested) return nested;
      }
      return entry;
    });
    const result = listsStore.addItems(expanded, listId);
    if (announce) this._announceListNotice(result, listId);
    return result;
  }

  /**
   * Add a single item to the active list
   * @param {string} text - Item text
   * @param {string} [listId] - Optional list ID
   * @param {Object} [options] - Optional placement hints ({ position, afterItemId })
   */
  addItem(text, listId = null, options = {}) {
    if (!text) return false;
    return listsStore.addItem(text, listId, options);
  }

  /**
   * Add several items at once. Entries may be plain strings or
   * {text, checked} objects — pasted lists carry ticked items.
   */
  addItems(items, listId = null, options = {}) {
    return listsStore.addItems(items, listId, options);
  }

  /**
   * Toggle the checked state of an item
   * @param {number|string} itemId - ID of the item to toggle
   * @param {string} [listId] - Optional list ID
   */
  toggleItem(itemId, listId = null) {
    listsStore.toggleItem(itemId, listId);
  }

  addSubItem(itemId, text, listId = null) {
    return listsStore.addSubItem(itemId, text, listId);
  }

  toggleSubItem(itemId, subItemId, listId = null) {
    return listsStore.toggleSubItem(itemId, subItemId, listId);
  }

  removeSubItem(itemId, subItemId, listId = null) {
    return listsStore.removeSubItem(itemId, subItemId, listId);
  }

  promoteSubItem(itemId, subItemId, listId = null) {
    return listsStore.promoteSubItem(itemId, subItemId, listId);
  }

  /**
   * Edit an item's text
   * @param {number|string} itemId - ID of the item to edit
   * @param {string} newText - New text for the item
   * @param {string} [listId] - Optional list ID
   */
  editItem(itemId, newText, listId = null) {
    listsStore.editItem(itemId, newText, listId);
  }

  /**
   * Remove an item from the active list
   * @param {number|string} itemId - ID of the item to remove
   * @param {string} [listId] - Optional list ID
   */
  removeItem(itemId, listId = null) {
    listsStore.removeItem(itemId, listId);
  }

  /**
   * Move an item from one list to another
   * @param {number|string} itemId - ID of the item to move
   * @param {string} fromListId - Source list ID
   * @param {string} toListId - Destination list ID
   */
  moveItem(itemId, fromListId, toListId) {
    return listsStore.moveItem(itemId, fromListId, toListId);
  }

  /**
   * Remove the last item from the active list
   */
  removeLastItem(listId = null) {
    const state = get(listsStore);
    const targetListId = listId || state.activeListId;
    const targetList = state.lists.find((list) => list.id === targetListId);
    const items = targetList?.items || [];
    if (items.length > 0) {
      const lastItem = items[items.length - 1];
      listsStore.removeItem(lastItem.id, targetListId);
      return true;
    }
    return false;
  }

  /**
   * Clear all items from the active list
   * @param {string} [listId] - Optional list ID
   */
  clearActiveList(listId = null) {
    listsStore.clearList(listId);
  }

  /**
   * Delete a list by ID
   * @param {string} listId - ID of the list to delete
   */
  deleteList(listId) {
    listsStore.deleteList(listId);
  }

  /**
   * Rename the active list
   * @param {string} newName - New name for the list
   */
  renameActiveList(newName) {
    listsStore.renameList(newName);
  }

  /**
   * Reorder items in the active list
   * @param {Array} reorderedItems - Array of items in their new order
   * @param {string} [listId] - Optional list ID
   */
  reorderItems(reorderedItems, listId = null) {
    listsStore.reorderItems(reorderedItems, listId);
  }
}

// Export a singleton instance
export const listsService = new ListsService();
