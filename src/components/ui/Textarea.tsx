"use client";

import { TextareaHTMLAttributes, forwardRef, useRef, useState, useCallback, ClipboardEvent, DragEvent, useId } from "react";
import { Spinner } from "./Spinner";

interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  error?: string;
  dirty?: boolean;
  onFileUpload?: (file: File) => Promise<string>;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ label, error, dirty, className = "", onFileUpload, onChange, id, ...props }, ref) => {
    const generated = useId();
    const textareaId = id ?? generated;
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [uploading, setUploading] = useState(false);
    const [uploadError, setUploadError] = useState("");
    const innerRef = useRef<HTMLTextAreaElement | null>(null);

    const setRefs = useCallback(
      (el: HTMLTextAreaElement | null) => {
        innerRef.current = el;
        if (typeof ref === "function") ref(el);
        else if (ref) ref.current = el;
      },
      [ref]
    );

    const insertAtCursor = useCallback(
      (text: string) => {
        const textarea = innerRef.current;
        if (!textarea) return;

        const start = textarea.selectionStart;
        const end = textarea.selectionEnd;
        const before = textarea.value.substring(0, start);
        const after = textarea.value.substring(end);
        const newValue = before + text + after;

        // Trigger React onChange
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          "value"
        )?.set;
        nativeInputValueSetter?.call(textarea, newValue);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));

        // Set cursor after inserted text
        requestAnimationFrame(() => {
          textarea.selectionStart = textarea.selectionEnd = start + text.length;
          textarea.focus();
        });
      },
      []
    );

    const handleFile = useCallback(
      async (file: File) => {
        if (!onFileUpload) return;
        setUploading(true);
        setUploadError("");
        try {
          const markdown = await onFileUpload(file);
          insertAtCursor(markdown + "\n");
        } catch (err) {
          setUploadError(err instanceof Error && err.message ? err.message : `${file.name} could not be uploaded.`);
        } finally {
          setUploading(false);
        }
      },
      [onFileUpload, insertAtCursor]
    );

    const handlePaste = useCallback(
      (e: ClipboardEvent<HTMLTextAreaElement>) => {
        if (!onFileUpload) return;
        const items = e.clipboardData?.items;
        if (!items) return;

        for (const item of Array.from(items)) {
          if (item.kind === "file") {
            e.preventDefault();
            const file = item.getAsFile();
            if (file) handleFile(file);
            return;
          }
        }
      },
      [onFileUpload, handleFile]
    );

    const handleDrop = useCallback(
      (e: DragEvent<HTMLTextAreaElement>) => {
        if (!onFileUpload) return;
        const files = e.dataTransfer?.files;
        if (!files?.length) return;

        e.preventDefault();
        handleFile(files[0]);
      },
      [onFileUpload, handleFile]
    );

    return (
      <div className="w-full">
        {label && (
          <label
            htmlFor={textareaId}
            className="flex items-center gap-2 text-sm font-medium text-text-muted mb-1"
          >
            {label}
            {dirty && (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-warning"
                title="Unsaved"
              />
            )}
          </label>
        )}
        <div className="relative">
          <textarea
            ref={setRefs}
            id={textareaId}
            className={`focus-ring w-full rounded-lg border bg-bg-input px-3 py-2 text-text min-h-[88px]
              placeholder:text-text-muted resize-y
              ${error ? "border-danger" : dirty ? "border-warning/60" : "border-border"}
              ${className}`}
            onPaste={handlePaste}
            onDrop={handleDrop}
            onChange={onChange}
            {...props}
          />
          {onFileUpload && (
            <>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                aria-label="Attach a file"
                aria-busy={uploading}
                className="absolute bottom-2 right-2 text-text-muted hover:text-text p-1 rounded transition-colors"
                title="Attach file (or paste/drop)"
              >
                {uploading ? (
                  <Spinner size="md" />
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
                  </svg>
                )}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFile(file);
                  e.target.value = "";
                }}
              />
            </>
          )}
        </div>
        {error && <p className="mt-1 text-sm text-danger">{error}</p>}
        {uploadError && (
          <p role="alert" className="mt-1 text-sm text-danger" data-testid="upload-error">
            {uploadError}
          </p>
        )}
      </div>
    );
  }
);

Textarea.displayName = "Textarea";
