import React, { useState } from 'react';
import { Box, GitBranch, Globe, X } from 'lucide-react';
import type { WalkthroughTab } from '../types/walkthrough';
import { triggerHaptic } from '../services/nativeBridge';

interface BottomNavProps {
  activeTab: WalkthroughTab;
  onSelectTab: (tab: WalkthroughTab) => void;
}

const TABS: Array<{
  id: WalkthroughTab;
  label: string;
  shortDesc: string;
  Icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}> = [
  {
    id: 'splat',
    label: '3D Splat',
    shortDesc: 'Video to 3D',
    Icon: Box,
  },
  {
    id: 'branching',
    label: 'Branching',
    shortDesc: 'Interactive',
    Icon: GitBranch,
  },
  {
    id: '360',
    label: '360° Tour',
    shortDesc: 'Dual-Lens',
    Icon: Globe,
  },
];

export const BottomNav: React.FC<BottomNavProps> = ({
  activeTab,
  onSelectTab,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const activeMode = TABS.find((tab) => tab.id === activeTab) ?? TABS[0];

  return (
    <nav aria-label="Walkthrough modes" className="pointer-events-none fixed bottom-0 left-0 z-50 safe-x safe-bottom">
      {isExpanded && (
        <button
          type="button"
          aria-label="Close mode menu"
          className="pointer-events-auto fixed inset-0 z-40 bg-black/50 backdrop-blur-[2px]"
          onClick={() => setIsExpanded(false)}
        />
      )}
      <div className="pointer-events-auto relative z-50 mb-1 flex flex-col-reverse items-start">
        <button
          type="button"
          aria-label="Switch walkthrough mode"
          aria-expanded={isExpanded}
          title="Switch walkthrough mode"
          onClick={() => setIsExpanded((expanded) => !expanded)}
          className="relative z-10 flex h-12 w-12 items-center justify-center rounded-full border border-white/[0.08] bg-[#141416] text-[#F4F4F5] shadow-[0_6px_16px_rgba(0,0,0,0.5)] active:bg-[#2a2a2f]"
        >
          <activeMode.Icon className={`absolute h-5 w-5 transition-all duration-200 ${isExpanded ? 'rotate-45 scale-75 opacity-0' : 'rotate-0 scale-100 opacity-100'}`} strokeWidth={1.5} />
          <X className={`absolute h-5 w-5 transition-all duration-200 ${isExpanded ? 'rotate-0 scale-100 opacity-100' : '-rotate-45 scale-75 opacity-0'}`} strokeWidth={1.5} />
        </button>
        {isExpanded && (
          <div className="mb-3 flex flex-col-reverse gap-3">
            {TABS.map(({ id, label, Icon }) => {
              const isActive = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-label={`Switch to ${label}`}
                  title={label}
                  onClick={() => {
                    void triggerHaptic('selection');
                    onSelectTab(id);
                    setIsExpanded(false);
                  }}
                  className="flex items-center gap-2.5 text-left"
                >
                  <span className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-white/[0.08] shadow-[0_6px_16px_rgba(0,0,0,0.5)] ${isActive ? 'bg-[#F4F4F5] text-[#09090B]' : 'bg-[#1E1E22] text-[#8E8E93]'}`}>
                    <Icon className="h-5 w-5" strokeWidth={1.5} />
                  </span>
                  <span className="rounded-full border border-white/[0.08] bg-[#141416] px-2.5 py-1 text-[11px] font-medium text-[#F4F4F5] shadow-[0_6px_16px_rgba(0,0,0,0.5)]">
                    {id === 'splat' ? '3D' : id === 'branching' ? 'Branching' : '360°'}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </nav>
  );
};
