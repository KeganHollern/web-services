import { Fragment } from "react";

/** A post's title that can also break inside very long names like publicVariableEventHandlers, so it fits a phone. */
export function Title({ children }: { children: string }) {
    return children.split(/(\S{16,})/).map((text, index) => (
        <Fragment key={index}>
            {index % 2 === 0
                ? text
                : text.split(/(?<=[a-z])(?=[A-Z])/).map((part, at) => (
                      <Fragment key={at}>
                          {at > 0 && <wbr />}
                          {part}
                      </Fragment>
                  ))}
        </Fragment>
    ));
}
