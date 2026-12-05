/**
 * A small rich-text editor for signatures.
 *
 * Signatures may carry styling — bold, cursive, colour, an image — so the
 * signature field is a `contentEditable` with a minimal toolbar rather than a
 * plain textarea. The value is HTML; it is sanitised server-side on save
 * (`sanitizeSignatureHtml`) and again on send, so this component never has to
 * vouch for what it produced.
 *
 * Typing without touching the toolbar stays plain text: a composer that
 * produces `<div>` wrappers around ordinary words would turn every signature
 * into "rich" markup, so the value is read back as text unless it carries a
 * tag beyond the line containers the editor itself adds.
 */

import { useEffect, useRef } from 'react'

import { cn } from '#/lib/utils'

/** Tags the editor itself wraps lines in; anything beyond these is real markup. */
const CONTAINER_ONLY = /<(?!\/?(?:div|br)\b)[a-z][^>]*>/i

function readValue(element: HTMLElement): string {
  const html = element.innerHTML
  if (!CONTAINER_ONLY.test(html)) return element.innerText
  return html
}

export function SignatureEditor({
  value,
  onChange,
  disabled = false,
  placeholder = 'Kind regards, Nils',
  className,
}: {
  /** HTML (or plain text) of the signature. */
  value: string
  onChange: (html: string) => void
  disabled?: boolean
  placeholder?: string
  className?: string
}) {
  const editorRef = useRef<HTMLDivElement>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  // Sync from the outside (loading a saved style) without clobbering the caret
  // on every keystroke: only write when the incoming value differs from what
  // is already shown.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    if (editor.innerHTML !== value) {
      editor.innerHTML = value
    }
  }, [value])

  const run = (command: string, arg?: string) => {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    document.execCommand(command, false, arg)
    onChangeRef.current(readValue(editor))
  }

  const buttonClass =
    'rounded border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50'

  return (
    <div
      className={cn('rounded-md border border-border bg-background', className)}
    >
      <div className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1">
        <button
          type="button"
          aria-label="Bold"
          title="Bold"
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run('bold')}
          className={cn(buttonClass, 'font-bold')}
        >
          B
        </button>
        <button
          type="button"
          aria-label="Italic"
          title="Italic"
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run('italic')}
          className={cn(buttonClass, 'italic')}
        >
          I
        </button>
        <button
          type="button"
          aria-label="Underline"
          title="Underline"
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run('underline')}
          className={cn(buttonClass, 'underline')}
        >
          U
        </button>
        <button
          type="button"
          aria-label="Strikethrough"
          title="Strikethrough"
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => run('strikeThrough')}
          className={cn(buttonClass, 'line-through')}
        >
          S
        </button>
        <label
          className="flex items-center gap-1 text-[11px] text-muted-foreground"
          title="Text colour"
        >
          <input
            type="color"
            aria-label="Text colour"
            disabled={disabled}
            defaultValue="#000000"
            onMouseDown={(event) => event.preventDefault()}
            onChange={(event) => run('foreColor', event.target.value)}
            className="h-5 w-7 cursor-pointer rounded border border-border bg-transparent p-0 disabled:opacity-50"
          />
          Colour
        </label>
        <button
          type="button"
          aria-label="Insert image"
          title="Insert image by URL"
          disabled={disabled}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            const url = window.prompt('Image URL (https://…)')
            if (url && /^https:\/\/\S+$/i.test(url.trim())) {
              run('insertImage', url.trim())
            }
          }}
          className={buttonClass}
        >
          Image
        </button>
      </div>
      <div
        ref={editorRef}
        contentEditable={!disabled}
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onInput={(event) => onChangeRef.current(readValue(event.currentTarget))}
        className="min-h-16 w-full px-2 py-1.5 text-sm text-foreground outline-none [&:empty]:before:text-muted-foreground [&:empty]:before:content-[attr(data-placeholder)]"
      />
    </div>
  )
}
