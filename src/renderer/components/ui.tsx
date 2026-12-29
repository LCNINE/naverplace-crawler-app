import type { InputHTMLAttributes, ReactNode } from "react";

export function Page({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex max-w-[520px] flex-col gap-3 px-5 pb-6 pt-1">{children}</main>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card pb-2 pt-5">
      <h2 className="px-6 pb-2 text-[19px] font-bold leading-7">{title}</h2>
      {children}
    </section>
  );
}

/** 뒤로 가기가 있는 입력 화면 */
export function Sheet({ title, lead, onBack, children }: {
  title: string;
  lead?: string;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <section className="card px-6 pb-6 pt-5">
      <button
        type="button"
        onClick={onBack}
        aria-label="뒤로"
        className="-ml-3 grid h-11 w-11 place-items-center rounded-xl hover:bg-ground"
      >
        <Icon size={24} path="M15 5l-7 7 7 7" />
      </button>
      <h1 className="mt-2 text-[26px] font-bold leading-9">{title}</h1>
      {lead && <p className="mt-1 text-sub">{lead}</p>}
      <div className="mt-7 flex flex-col gap-6">{children}</div>
    </section>
  );
}

export function TextField({ label, ...input }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block text-[15px] text-sub">
      {label}
      <input type="text" className="field" {...input} />
    </label>
  );
}

export function SwitchRow({ label, hint, on, onChange }: {
  label: string;
  hint?: string;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className="row min-h-[64px]"
    >
      <span className="flex-1 font-semibold">
        {label}
        {hint && <span className="block text-[15px] font-normal leading-[22px] text-sub">{hint}</span>}
      </span>
      <span
        aria-hidden="true"
        className={`flex h-[30px] w-[50px] rounded-full p-[3px] transition-colors ${on ? "bg-brand" : "bg-[#c4cad1]"}`}
      >
        <span
          className={`h-6 w-6 rounded-full bg-white transition-transform ${on ? "translate-x-5" : ""}`}
        />
      </span>
    </button>
  );
}

export function LinkRow({ label, value, onClick }: { label: string; value: string; onClick: () => void }) {
  return (
    <button type="button" className="row" onClick={onClick}>
      <span className="flex-1 font-semibold">{label}</span>
      <span className="text-[15px] text-sub">{value}</span>
      <Chevron />
    </button>
  );
}

export function ErrorText({ children }: { children: ReactNode }) {
  return children ? (
    <p role="alert" className="text-[15px] text-danger">
      {children}
    </p>
  ) : null;
}

export const Chevron = () => (
  <span className="text-[#a5adb6]">
    <Icon size={18} path="M9 5l7 7-7 7" />
  </span>
);

export function Icon({ size, path }: { size: number; path: string }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={48 / size}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={path} />
    </svg>
  );
}
