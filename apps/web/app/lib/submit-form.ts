import type { FormEvent } from "react";

/** Form submit handler that keeps what was typed: React clears a form after its `action` runs, even when it failed. */
export function submitForm(handler: (formData: FormData) => unknown) {
    return (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        void handler(new FormData(event.currentTarget));
    };
}
