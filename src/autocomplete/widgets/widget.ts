/* eslint-disable @typescript-eslint/unbound-method */

import { widget as Widget } from '$:/core/modules/widgets/widget.js';
import { autocomplete, OnStateChangeProps } from '@algolia/autocomplete-js';
import type { AutocompleteNavigator } from '@algolia/autocomplete-shared/dist/esm/core/AutocompleteNavigator';
import { IChangedTiddlers, IParseTreeNode, ITiddlerFields, IWidgetInitialiseOptions } from 'tiddlywiki';
import '@algolia/autocomplete-theme-classic';
import { AutocompleteState } from '@algolia/autocomplete-core';
import { observe, unobserve } from '@seznam/visibility-observer';
import { ContextAction, contextActions, contextReducer, IContext } from './utils/context';
import { fixPanelPosition } from './utils/fixPanelPosition';
import { getActiveElement } from './utils/getFocused';
import { getSubPlugins } from './utils/getSubPlugins';
import { handleDarkMode } from './utils/handleDarkMode';
import { computePhase } from './utils/phaseRouter';
import { createScopedSources } from './utils/scopedSources';
import { uniqSourcesBy } from './utils/uniqSourcesBy';

class AutoCompleteSearchWidget extends Widget {
  id = 'default';
  refresh(changedTiddlers: IChangedTiddlers) {
    if (this.hasSourceFilters) {
      const changedAttributes = this.computeAttributes();
      if (Object.keys(changedAttributes).length > 0 || Object.hasOwn(changedTiddlers, '$:/language')) {
        const focused = this.domNodes[0]?.contains(document.activeElement);
        this.refreshSelf();
        if (focused) (this.domNodes[0] as HTMLElement).querySelector('input')!.focus();
        return true;
      }
      if (this.autoCompleteState?.state.isOpen) void this.autoCompleteInstance!.refresh();
    }
    return false;
  }

  constructor(parseTreeNode: IParseTreeNode, options?: IWidgetInitialiseOptions) {
    super(parseTreeNode, options);
    this.fixPanelPosition = this.fixPanelPosition.bind(this);
  }

  /** We restore focus of element when we are close */

  previouslyFocusedElement: HTMLElement | null = null;
  autoCompleteInstance: ReturnType<typeof autocomplete<ITiddlerFields>> | undefined;
  /** Can't get state from its instance, so use this as a way to get state */
  autoCompleteState?: OnStateChangeProps<ITiddlerFields>;
  /**
   * Flag set by command-message/command-action-string onSelect to tell onEnter that the
   * command has already been executed and navigation should be suppressed.
   *
   * WHY: Algolia passes a state *snapshot* to navigator.navigate(onEnter) — changes made
   * via setContext inside onSelect do NOT reflect in that snapshot. So we cannot rely on
   * context.noNavigate being visible inside onEnter when the source's onSelect set it.
   * Using an instance variable bypasses the snapshot problem entirely.
   */
  commandHandled = false;
  commandKeepOpen = false;
  /** Is it in ctrl+tab mode that is used to cycle through opened story tiddlers. In this mode only history is shown, no other features. */
  cycleHistoryMode = false;
  /** Auto set focus to input and open the panel on widget render. */
  autoFocus = true;
  /** By default panel is below input. Disable this to let it center on top of window. */
  panelBelowInput = true;
  /** By default we use @seznam/visibility-observer to destroy on unseen */
  destroyWhenNotVis = false;
  get hasSourceFilters() {
    return this.hasParseTreeNodeAttribute('candidateFilter') || this.hasParseTreeNodeAttribute('actionFilter');
  }

  removeChildDomNodes() {
    if (this.hasSourceFilters) {
      this.autoCompleteInstance?.destroy();
      window.removeEventListener('resize', this.fixPanelPosition);
    }
    super.removeChildDomNodes();
  }

  render(parent: Element, nextSibling: Element) {
    this.parentDomNode = parent;
    this.computeAttributes();
    this.execute();
    this.id = this.getAttribute('id', 'default');
    const hasSourceFilters = this.hasSourceFilters;
    // params are get from `$:/plugins/linonetwo/autocomplete/DefaultCommandPalette` using transclusion from `$:/temp/auto-complete-search/default/opened`
    const initialPrefix = (hasSourceFilters ? this.autoCompleteState?.state.query : undefined) ?? this.getAttribute('prefix', '');
    this.cycleHistoryMode = !hasSourceFilters && this.getAttribute('cycleHistoryMode', 'no') === 'yes';
    this.autoFocus = this.getAttribute('autoFocus', 'yes') === 'yes';
    this.panelBelowInput = this.getAttribute('panelBelowInput', 'yes') === 'yes';
    this.destroyWhenNotVis = this.getAttribute('destroyWhenNotVis', 'no') === 'yes';
    const titlePriorityText = this.wiki.getTiddlerText('$:/plugins/linonetwo/autocomplete/configs/TitlePriorityText', 'no') === 'yes';
    const containerElement = $tw.utils.domMaker('nav', {
      class: 'tw-auto-complete-container',
    });
    const selectedText = window.getSelection()?.toString() || '';
    this.parentDomNode.insertBefore(containerElement, nextSibling);
    this.domNodes.push(containerElement);

    handleDarkMode();
    const removeDuplicates = uniqSourcesBy<ITiddlerFields>(({ item }) => item.title);
    this.previouslyFocusedElement = getActiveElement();
    const updateState = (nextState: OnStateChangeProps<ITiddlerFields>) => {
      this.autoCompleteState = nextState;
    };
    this.autoCompleteInstance = autocomplete<ITiddlerFields>({
      id: this.id,
      container: containerElement,
      classNames: {
        panel: `tw-commandpalette-panel-${this.id}`,
      },
      placeholder: this.getAttribute('placeholder', 'Search for tiddlers'),
      ...(this.hasAttribute('detachedMediaQuery') ? { detachedMediaQuery: this.getAttribute('detachedMediaQuery') } : {}),
      initialState: {
        query: initialPrefix,
      },
      defaultActiveItemId: 0,
      onStateChange(nextState) {
        updateState(nextState);
        if (hasSourceFilters) return;

        // Automatically compute and update phase based on query and context
        const context = nextState.state.context as IContext;
        const newPhase = computePhase(nextState.state.query, context);

        // Only update context and refresh if phase actually changed
        if (context.phase !== newPhase) {
          nextState.setContext({ phase: newPhase } satisfies Partial<IContext>);
          // refresh() triggers all sources' getSources to re-execute
          void nextState.refresh().catch((error: unknown) => {
            console.error('Error refreshing after phase change', error);
          });
        }
      },
      autoFocus: this.autoFocus,
      openOnFocus: this.getAttribute('openOnFocus', this.autoFocus ? 'yes' : 'no') === 'yes',
      ignoreCompositionEvents: true,
      navigator: {
        navigate: this.onEnter.bind(this) satisfies AutocompleteNavigator<ITiddlerFields>['navigate'],
        navigateNewTab: this.onCtrlEnter.bind(this) satisfies AutocompleteNavigator<ITiddlerFields>['navigateNewTab'],
        navigateNewWindow: this.onShiftEnter.bind(this) satisfies AutocompleteNavigator<ITiddlerFields>['navigateNewWindow'],
      },
      ...(hasSourceFilters ? { getSources: createScopedSources(this) } : { plugins: getSubPlugins(this.id) }),
      reshape({ sourcesBySourceId }) {
        if (hasSourceFilters) return Object.values(sourcesBySourceId);
        const {
          'title': titleSource,
          'story-history': storyHistorySource,
          'recent-searches': recentSearchesSource,
          'text': textSource,
          ...rest
        } = sourcesBySourceId;
        // this will also affect `priority` field. The order here is more important than `priority` field.
        return [
          ...removeDuplicates(...[...(titlePriorityText ? [titleSource, textSource] : [textSource, titleSource]), recentSearchesSource, storyHistorySource].filter(Boolean)),
          ...Object.values(rest),
        ];
      },
    });
    this.autoCompleteInstance.setContext({ widget: this, selectedText, cycleHistoryMode: this.cycleHistoryMode } satisfies IContext);
    this.onCommandPaletteInputDOMInit(containerElement);
    this.onCommandPaletteDetachedDOMInit(containerElement);
  }

  onVisibilityChange(
    visibilityEntry: IntersectionObserverEntry & {
      target: HTMLElement;
    },
  ) {
    if (!visibilityEntry.isIntersecting) {
      this.destroy();
      unobserve(visibilityEntry.target, this.onVisibilityChange.bind(this));
    }
  }

  onEnter({ itemUrl, state }: {
    item: ITiddlerFields;
    itemUrl: string;
    state: AutocompleteState<ITiddlerFields>;
  }): void {
    if (state.query.trim() !== '') {
      (state.context as IContext).addHistoryItem?.(state.query);
    }
    const context = state.context as IContext;
    // Check instance flag first: if a command plugin already handled the action
    // in onSelect (e.g. tm-new-tiddler), do not navigate to the tiddler URL.
    if (this.commandHandled) {
      const keepOpen = this.commandKeepOpen;
      this.commandHandled = false;
      this.commandKeepOpen = false;
      if (!keepOpen) this.setCloseState();
      this.clearContext();
      return;
    }
    if (context.newQuery !== undefined) {
      this.autoCompleteInstance?.setQuery(context.newQuery);
      this.autoCompleteInstance?.setContext({ newQuery: undefined } satisfies IContext);
      // use query to re-search, and will set activeItemId to defaultActiveItemId
      void this.autoCompleteInstance?.refresh();
      // When newQuery is set we are in "continue-query" mode:
      // the panel must stay open for the next step.
      // Do NOT navigate or close regardless of noNavigate/noClose flags —
      // callers in continue-query mode always pair newQuery with noNavigate+noClose,
      // but guard here to prevent accidental close if they forget.
      this.clearContext();
      return;
    }
    if (!context.noNavigate) {
      // let layout handle the layout change before navigation https://github.com/Jermolene/TiddlyWiki5/discussions/8123
      // $tw.wiki.setText('$:/layout', 'text', undefined, '', { suppressTimestamp: true });
      this.dispatchEvent({
        type: 'tm-navigate',
        navigateTo: itemUrl,
        navigateFromNode: this,
      });
    }
    if (!context.noClose) {
      this.setCloseState();
    }
    this.clearContext();
  }

  onCtrlEnter({ itemUrl, state }: {
    item: ITiddlerFields;
    itemUrl: string;
    state: AutocompleteState<ITiddlerFields>;
  }) {
    $tw.utils.copyToClipboard(itemUrl);
    if (!state.context.noClose) {
      this.setCloseState();
    }
    this.clearContext();
  }

  onShiftEnter({ state }: {
    item: ITiddlerFields;
    itemUrl: string;
    state: AutocompleteState<ITiddlerFields>;
  }) {
    // It used to open in new window.
    // window.open(`${window.location.origin}/#:${_itemUrl}`, '_blank');
    // Now it create a temporary tiddler with search results.
    const template = this.wiki.getTiddler('$:/plugins/linonetwo/autocomplete/widget/templates/FilterResultTemplate');
    const context = state.context as IContext;

    const filter = context.filter || context.filterToOpen;
    if (template && filter) {
      const title = `$:/temp/volatile/${Date.now()}`;
      this.wiki.addTiddler({ ...template.fields, title, filter });
      this.dispatchEvent({
        type: 'tm-navigate',
        navigateTo: title,
      });
    }
    if (!context.noClose) {
      this.setCloseState();
    }
    this.clearContext();
  }

  clearContext() {
    this.autoCompleteInstance?.setContext(contextReducer(contextActions.clearTransient()));
  }

  /**
   * Dispatch a typed action to update the autocomplete context via the reducer.
   * Use this instead of calling setContext() directly — it documents intent
   * and ensures consistent state transitions.
   *
   * Source plugins that have access to `parameters.setContext` can also call
   * `parameters.setContext(contextReducer(action))` directly without going
   * through the widget.
   */
  dispatch(action: ContextAction): void {
    this.autoCompleteInstance?.setContext(contextReducer(action));
  }

  /**
   * Handle full screen search mode on mobile
   * @url https://www.algolia.com/doc/ui-libraries/autocomplete/core-concepts/detached-mode/
   * @returns
   */
  onCommandPaletteDetachedDOMInit(containerElement: HTMLElement) {
    const buttonElement = containerElement.querySelector<HTMLButtonElement>('button.aa-DetachedSearchButton');
    if (buttonElement === null) {
      return;
    }
    buttonElement.click();
    buttonElement.style.display = 'none';
    const detachedElement = (this.document as unknown as Document).querySelector<HTMLDivElement>('body.aa-Detached > div.aa-DetachedOverlay');
    if (detachedElement === null) {
      return;
    }
    if (this.destroyWhenNotVis) {
      observe(detachedElement, this.onVisibilityChange.bind(this));
    }
  }

  /**
   * Do things after command palette UI is initialized.
   */
  onCommandPaletteInputDOMInit(containerElement: HTMLElement) {
    const inputElement = containerElement.querySelector<HTMLInputElement>('input');
    if (inputElement === null) {
      return;
    }
    if (this.destroyWhenNotVis) {
      observe(containerElement, this.onVisibilityChange.bind(this));
    }
    this.registerHistoryKeyboardHandlers(inputElement);
    // autoFocus param is not working, focus manually.
    if (this.autoFocus) {
      inputElement.focus();
    }
    // no API to listen esc, listen manually
    inputElement.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.setCloseState();
        return;
      }
      // pressing enter is useless (it auto searches), and will cause dropdown to close, so ignore it.
      if (event.key === 'Enter') {
        this.autoCompleteInstance?.setIsOpen(true);
        event.stopPropagation();
        event.preventDefault();
      }
    });
    if (this.panelBelowInput) {
      this.fixPanelPosition();
      inputElement.addEventListener('focus', this.fixPanelPosition);
      inputElement.addEventListener('blur', this.fixPanelPosition);
      window.addEventListener('resize', this.fixPanelPosition);
    }
    /* eslint-enable @typescript-eslint/unbound-method */
  }

  fixPanelPosition() {
    fixPanelPosition(this.parentDomNode);
  }

  historySwitchActiveItemId?: number;

  registerHistoryKeyboardHandlers(inputElement: HTMLInputElement) {
    if (!this.cycleHistoryMode) return;
    inputElement.addEventListener('keydown', (event) => {
      if (this.autoCompleteInstance === undefined) return;
      // when use ctrl+tab to switch between history, when release tab (while still holding ctrl), do nothing after palette open.
      if (event.key === 'Tab' && event.ctrlKey) {
        this.historySwitchActiveItemId = (this.historySwitchActiveItemId ?? this.autoCompleteState?.state.activeItemId ?? 0) + (event.shiftKey ? -1 : 1);
        const collectionLength = this.autoCompleteState?.state.collections[0]?.items?.length ?? 0;
        if (this.historySwitchActiveItemId === -1) {
          this.historySwitchActiveItemId = Math.max(collectionLength - 1, 0);
        } else if (this.historySwitchActiveItemId >= collectionLength) {
          this.historySwitchActiveItemId = 0;
        }
        this.autoCompleteInstance.setActiveItemId(this.historySwitchActiveItemId);
        this.autoCompleteInstance.setIsOpen(true);
        event.stopPropagation();
        event.preventDefault();
      }
    });
    inputElement.addEventListener('keyup', (event) => {
      if (this.autoCompleteInstance === undefined) return;
      if (event.key === 'Tab' && event.ctrlKey) {
        event.stopPropagation();
        event.preventDefault();
        return;
      }
      // when release ctrl, and we are in history mode (no query), open the tiddler.
      if (event.key === 'Control' && this.autoCompleteState?.state.query === '') {
        event.stopPropagation();
        event.preventDefault();
        const item = this.autoCompleteState.state.collections.find(({ source }) => source.sourceId === 'story-history')?.items[this.autoCompleteState.state.activeItemId ?? 0];
        if (!item) return;
        this.autoCompleteInstance.navigator.navigate({ item, itemUrl: item.title, state: this.autoCompleteState.state });
      }
    });
  }

  setCloseState() {
    $tw.wiki.deleteTiddler(`$:/temp/auto-complete-search/${this.id}/opened`);
    this.autoCompleteInstance?.setIsOpen(false);
    const panelElement = (this.document as unknown as Document).querySelector(`.tw-commandpalette-panel-${this.id}`);
    panelElement?.remove();
  }

  destroy() {
    this.setCloseState();
    const containerElement = this.domNodes[0];
    this.autoCompleteInstance?.destroy();
    containerElement.remove();
    this.parentDomNode = undefined;
    this.autoCompleteInstance = undefined;
    /* eslint-disable @typescript-eslint/unbound-method */
    window.removeEventListener('resize', this.fixPanelPosition);
    /* eslint-enable @typescript-eslint/unbound-method */
    this.previouslyFocusedElement?.focus();
  }
}

declare let exports: {
  ['auto-complete-search']: typeof AutoCompleteSearchWidget;
};
exports['auto-complete-search'] = AutoCompleteSearchWidget;
