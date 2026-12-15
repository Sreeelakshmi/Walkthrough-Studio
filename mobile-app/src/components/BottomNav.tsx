import React, { useState } from 'react';
import { Box, ChevronUp, GitBranch, Globe } from 'lucide-react';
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
      <div className="pointer-events-auto relative mb-1 h-[52px] w-[52px]">
        {TABS.map(({ id, label, Icon }) => {
          const isActive = activeTab === id;
          const offset = id === 'splat'
            ? { x: 0, y: 66 }
            : id === 'branching'
              ? { x: 48, y: 48 }
              : { x: 66, y: 36 };
          return (
            <button
              key={id}
              type="button"
              tabIndex={isExpanded ? 0 : -1}
              aria-hidden={!isExpanded}
              aria-label={`Switch to ${label}`}
              title={`${label}: ${id === 'splat' ? 'Video to 3D' : id === 'branching' ? 'Interactive walkthrough' : '360 degree tour'}`}
              onClick={() => {
                void triggerHaptic('selection');
                onSelectTab(id);
                setIsExpanded(false);
              }}
              className={`absolute bottom-0 left-0 flex h-11 w-11 flex-col items-center justify-center gap-0.5 rounded-full border border-white/[0.07] bg-[#1e1e22] text-zinc-300 shadow-[0_6px_16px_rgba(0,0,0,0.5)] transition-all duration-200 active:bg-[#2a2a2f] ${isExpanded ? 'scale-100 opacity-100' : 'pointer-events-none scale-75 opacity-0'}`}
              style={{ transform: isExpanded ? `translate(${offset.x}px, -${offset.y}px)` : 'translate(0, 0)' }}
            >
              <Icon className={`h-4 w-4 ${isActive ? 'text-[#F4F4F5]' : 'text-[#8E8E93]'}`} strokeWidth={1.5} />
              <span className="text-[7px] leading-none text-zinc-300">
                {id === 'splat' ? '3D' : id === 'branching' ? 'Branch' : '360°'}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          aria-label="Switch walkthrough mode"
          aria-expanded={isExpanded}
          title="Switch walkthrough mode"
          onClick={() => setIsExpanded((expanded) => !expanded)}
          className="absolute bottom-0 left-0 z-10 flex h-[52px] w-[52px] items-center justify-center rounded-full border border-white/[0.07] bg-[#141416] text-[#F4F4F5] shadow-[0_6px_16px_rgba(0,0,0,0.5)] transition active:bg-[#2a2a2f]"
        >
          <activeMode.Icon className="h-5 w-5" strokeWidth={1.5} />
          <ChevronUp className={`absolute bottom-1 right-1 h-3 w-3 text-[#8E8E93] transition-transform ${isExpanded ? 'rotate-180' : ''}`} strokeWidth={1.5} />
        </button>
      </div>
    </nav>
  );
};
