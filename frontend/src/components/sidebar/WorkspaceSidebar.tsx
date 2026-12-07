"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  FileText,
  Plus,
  MessageSquare,
  ShieldCheck,
  ChevronDown,
  ClipboardCheck,
  Search,
} from "lucide-react";

import {
  useChatContext,
  type AuditorPromptOption,
} from "../../context/ChatContext";

interface Conversation {
  id: string;
  title: string;
}

interface WorkspaceSidebarProps {
  onNewChat?: () => void;
}

function formatPromptDisplayTitle(prompt: AuditorPromptOption): string {
  const key = prompt.prompt_key || "";
  return key.replace(/^\[[^\]]+\]\s*/, "").trim() || prompt.prompt_label;
}

export default function WorkspaceSidebar({
  onNewChat,
}: WorkspaceSidebarProps) {
  const {
    conversations = [],
    activeConversationId,
    openConversation,
    selectedAgent,
    setSelectedAgent,
    setInputPrompt,
    selectedAuditPrompt,
    setSelectedAuditPrompt,
  } = useChatContext();

  const [auditorPrompts, setAuditorPrompts] = useState<AuditorPromptOption[]>(
    []
  );
  const [promptFilter, setPromptFilter] = useState("");
  const [promptsLoading, setPromptsLoading] = useState(true);

  useEffect(() => {
    let isMounted = true;
    async function loadPrompts() {
      try {
        const res = await fetch("/api/prompts", { cache: "no-store" });
        const data = await res.json();
        if (isMounted && data.success && Array.isArray(data.prompts)) {
          setAuditorPrompts(data.prompts);
        }
      } catch (err) {
        console.error("Failed to load auditor prompts:", err);
      } finally {
        if (isMounted) setPromptsLoading(false);
      }
    }
    void loadPrompts();
    return () => {
      isMounted = false;
    };
  }, []);

  const filteredPrompts = useMemo(() => {
    const q = promptFilter.trim().toLowerCase();
    if (!q) return auditorPrompts;
    return auditorPrompts.filter(
      (p) =>
        p.prompt_key.toLowerCase().includes(q) ||
        p.loan_type.toLowerCase().includes(q) ||
        p.transaction_type.toLowerCase().includes(q) ||
        (p.focus_summary || "").toLowerCase().includes(q)
    );
  }, [auditorPrompts, promptFilter]);

  const handleSelectAuditorPrompt = (prompt: AuditorPromptOption) => {
    setSelectedAgent("auditor");
    setSelectedAuditPrompt(prompt);
    setInputPrompt(prompt.prompt_text);
  };

  const typedConversations = conversations as Conversation[];

  return (
    <aside className="workspace-sidebar">
      {/* <div className="workspace-brand">
        <div className="workspace-logo">
          <FileText size={22} />
        </div>

        <div>
          <h2>Mortgage AI</h2>
        </div>
      </div> */}

      <button
        className="new-chat-button"
        onClick={onNewChat}
        type="button"
      >
        <Plus size={18} />
        New document
      </button>

      <div className="workspace-navigation">
        <p className="sidebar-label">WORKSPACE</p>

        <Link href="/" className="sidebar-link">
          <MessageSquare size={18} />
          Document Assistant
        </Link>
      </div>

      <div className="recent-documents">
        <p className="sidebar-label">RECENT CHATS</p>

        {typedConversations.length === 0 ? (
          <div className="recent-empty">
            <MessageSquare size={20} />
            <span>No conversations yet</span>
          </div>
        ) : (
          <div className="recent-chat-list">
            {typedConversations.map((conversation) => (
              <button
                key={conversation.id}
                type="button"
                className={`sidebar-link recent-chat-item ${activeConversationId === conversation.id ? "active" : ""
                  }`}
                onClick={() => openConversation(conversation.id)}
                title={conversation.title}
              >
                <MessageSquare size={16} />
                <span>{conversation.title}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="sidebar-agent-section">
        <p className="sidebar-label">ACTIVE AGENT</p>
        <div className="sidebar-agent-select-wrapper">
          <select
            id="agent-select"
            className="sidebar-agent-select"
            value={selectedAgent}
            onChange={(e) => setSelectedAgent(e.target.value)}
            aria-label="Select active agent"
          >
            <option value="orchestrator">orchestrator</option>
            <option value="data-extractor">data-extractor</option>
            <option value="auditor">auditor</option>
          </select>
          <ChevronDown size={14} className="sidebar-agent-select-arrow" />
        </div>

        <div className="sidebar-auditor-prompts">
          <div className="sidebar-auditor-prompts-header">
            <p className="sidebar-label">AUDITOR PROMPTS</p>
            {auditorPrompts.length > 0 && (
              <span className="sidebar-prompts-count">
                {filteredPrompts.length}
              </span>
            )}
          </div>

          <div className="sidebar-prompt-search">
            <Search size={13} />
            <input
              type="text"
              value={promptFilter}
              onChange={(e) => setPromptFilter(e.target.value)}
              placeholder="Filter prompts..."
              aria-label="Filter auditor prompts"
            />
          </div>

          {promptsLoading ? (
            <div className="recent-empty">
              <span>Loading prompts...</span>
            </div>
          ) : filteredPrompts.length === 0 ? (
            <div className="recent-empty">
              <span>No matching prompts</span>
            </div>
          ) : (
            <div className="auditor-prompt-list">
              {filteredPrompts.map((prompt) => {
                const isSelected = selectedAuditPrompt?.id === prompt.id;
                const displayTitle = formatPromptDisplayTitle(prompt);
                return (
                  <button
                    key={prompt.id}
                    type="button"
                    className={`sidebar-link auditor-prompt-item ${isSelected ? "active" : ""
                      }`}
                    onClick={() => handleSelectAuditorPrompt(prompt)}
                    title={prompt.prompt_key}
                  >
                    <ClipboardCheck size={14} />
                    <span>{displayTitle}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="sidebar-security">
        <ShieldCheck size={20} />

        <div>
          <strong>Secure Processing</strong>
          <span>Local document analysis</span>
        </div>
      </div>
    </aside>
  );
}
