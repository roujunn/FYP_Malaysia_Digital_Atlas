import { CheckCircle2, AlertCircle, Info, X } from "lucide-react";

export default function NotificationToast({ notifications, onDismiss }) {
  return <div className="toast-container" aria-live="polite" aria-relevant="additions">
    {notifications.map(item => {
      const Icon = item.kind === "error" ? AlertCircle : item.kind === "success" ? CheckCircle2 : Info;
      return <div className={`toast toast-${item.kind || "info"}`} key={item.id} role={item.kind === "error" ? "alert" : "status"}>
        <Icon size={18} /><span>{item.message}</span>
        <button type="button" aria-label="Dismiss notification" onClick={() => onDismiss(item.id)}><X size={16} /></button>
      </div>;
    })}
  </div>;
}
