/**
 * The v3 design-system primitives (docs/internal/ui-haul/v3/design-system.md, section 5).
 * Styled by `ui.css` through `data-ui` attributes only, so they never collide with the legacy classes
 * in `app/globals.css` while screens migrate one at a time.
 */
export { Badge, type BadgeProps, type BadgeTone } from "./badge";
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from "./button";
export {
  Card,
  CardBody,
  type CardBodyProps,
  CardFoot,
  CardHead,
  type CardHeadProps,
  CardLink,
  type CardLinkProps,
  type CardProps,
} from "./card";
export {
  Field,
  type FieldProps,
  Input,
  type InputProps,
  SearchInput,
  type SearchInputProps,
  Select,
  type SelectProps,
  Textarea,
  type TextareaProps,
} from "./field";
export { List, type ListProps, ListRow, type ListRowProps } from "./list-row";
export {
  MenuGroupLabel,
  MenuItem,
  type MenuItemProps,
  MenuOption,
  type MenuOptionProps,
  MenuSeparator,
  Popover,
  type PopoverPlacement,
  type PopoverProps,
  type PopoverRole,
  type PopoverSize,
  type PopoverTriggerProps,
  usePopover,
} from "./popover";
export {
  Avatar,
  type AvatarProps,
  AvatarStack,
  Chip,
  type ChipProps,
  EmptyState,
  type EmptyStateProps,
  IconTile,
  type IconTileProps,
  Kbd,
  Meter,
  type MeterPart,
  type MeterProps,
  PageHeader,
  type PageHeaderProps,
  Progress,
  type ProgressProps,
  Ring,
  type RingProps,
  type SegmentOption,
  SegmentedControl,
  type SegmentedControlProps,
  Skeleton,
  type SkeletonProps,
  type StepperStep,
  Stepper,
  type StepperProps,
  type StepState,
  Switch,
  type SwitchProps,
  type ToastOptions,
  ToastProvider,
  type ToastProviderProps,
  type ToastTone,
  useToast,
} from "./primitives";
export { StatCard, type StatCardProps, type StatDelta, sparkPath } from "./stat";
export { Tab, TabList, type TabListProps, TabPanel, type TabPanelProps, type TabProps, Tabs, type TabsProps } from "./tabs";
