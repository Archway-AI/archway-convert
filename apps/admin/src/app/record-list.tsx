"use client";

import {
  Button,
  Card,
  DataTable,
  EmptyState,
  FilterChips,
  ListControls,
  SelectField,
  type DataTableProps,
} from "@archwayai/ui/ui";
import { Search } from "lucide-react";
import { useState, type ReactNode } from "react";

type ListChoice = readonly [value: string, label: string];

export function RecordList<T>({
  choices,
  category,
  search,
  searchNoun = "records",
  searchHint,
  filter,
  empty,
  ...table
}: DataTableProps<T> & {
  choices: readonly ListChoice[];
  category: (row: T) => string;
  search?: (row: T) => string;
  searchNoun?: string | ((selected: string) => string);
  searchHint?: string | ((selected: string) => string);
  filter?: {
    label: string;
    choices: readonly ListChoice[];
    matches: (row: T, value: string) => boolean;
  };
  empty?: {
    title: string;
    description?: string;
    icon?: ReactNode;
    actions?: ReactNode;
  };
}) {
  const [selected, setSelected] = useState("all");
  const [query, setQuery] = useState("");
  const [refinement, setRefinement] = useState("all");
  const term = query.trim().toLocaleLowerCase();
  const rows = table.rows.filter(
    (row) =>
      (selected === "all" || category(row) === selected) &&
      (refinement === "all" || !filter || filter.matches(row, refinement)) &&
      (!term || !search || search(row).toLocaleLowerCase().includes(term)),
  );

  if (empty && !table.rows.length) {
    return (
      <EmptyState
        className="convert-list-empty"
        icon={empty.icon}
        title={empty.title}
        description={empty.description}
      >
        {empty.actions && <div className="actions">{empty.actions}</div>}
      </EmptyState>
    );
  }

  const chips = (
    <FilterChips
      label={table.label + " filters"}
      options={[
        { value: "all", label: "All", count: table.rows.length },
        ...choices.map(([value, label]) => ({
          value,
          label,
          count: table.rows.filter((row) => category(row) === value).length,
        })),
      ]}
      value={selected}
      onValueChange={setSelected}
    />
  );
  const searchLabel = "Search " + table.label.toLowerCase();
  const refinementLabel = filter?.choices.find(([value]) => value === refinement)?.[1];
  return (
    <div className="collection">
      {search ? (
        <ListControls
          label={searchLabel}
          placeholder={searchLabel}
          query={query}
          onSearch={setQuery}
          filters={
            filter && (
              <label className="field">
                {filter.label}
                <SelectField
                  aria-label={filter.label}
                  value={refinement}
                  onValueChange={setRefinement}
                  options={[
                    { value: "all", label: "All" },
                    ...filter.choices.map(([value, label]) => ({ value, label })),
                  ]}
                />
              </label>
            )
          }
          appliedFilters={
            refinementLabel
              ? [{ id: "refinement", label: refinementLabel, onRemove: () => setRefinement("all") }]
              : []
          }
        >
          {chips}
        </ListControls>
      ) : (
        chips
      )}
      {!rows.length && table.rows.length ? (
        <EmptyState
          className="convert-list-empty"
          icon={<Search />}
          title={
            term
              ? `No ${typeof searchNoun === "function" ? searchNoun(selected) : searchNoun} match “${query.trim()}”`
              : "No matches for these filters"
          }
          description={
            term
              ? typeof searchHint === "function"
                ? searchHint(selected)
                : searchHint
              : undefined
          }
        >
          <Button
            variant="secondary"
            onClick={() => {
              if (term) setQuery("");
              else {
                setRefinement("all");
                setSelected("all");
              }
            }}
          >
            {term ? "Clear search" : "Clear filters"}
          </Button>
        </EmptyState>
      ) : (
        <Card>
          <DataTable {...table} rows={rows} state={rows.length ? "ready" : "empty"} />
        </Card>
      )}
    </div>
  );
}
