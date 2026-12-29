import { createFileRoute } from "@tanstack/react-router";
import { Button } from "@astryxdesign/core/Button";
import { Heading } from "@astryxdesign/core/Heading";
import { Item } from "@astryxdesign/core/Item";
import { List } from "@astryxdesign/core/List";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";

export const Route = createFileRoute("/")({ component: Home });

const STEPS = [
  ["Ask", "An agent asks for something missing."],
  ["Add", "One tap puts it on the board."],
  ["Buy", "The same agent checks out."],
] as const;

function Home() {
  return (
    <Stack direction="vertical" gap={4} padding={4} maxWidth="48rem">
      <Text color="accent">Chalkboard to checkout</Text>
      <Heading level={1} type="display-3">
        Your chalkboard is the API.
      </Heading>
      <Text>
        An agent asks Linden for something that is not on the board. You add it in one tap. The same agent buys it,
        and PayPal captures the payment.
      </Text>
      <List hasDividers>
        {STEPS.map(([title, body]) => (
          <Item key={title} as="li" label={title} description={<Text color="secondary">{body}</Text>} />
        ))}
      </List>
      <Stack direction="horizontal" gap={2} wrap="wrap">
        <Button href="/judge" label="Run the judge tour" variant="primary" />
        <Button href="/shop" label="Open the shop" variant="secondary" />
        <Button href="/buy" label="Open the buyer" variant="ghost" />
      </Stack>
      <img src="/boards/opening.jpg" alt="Sample chalkboard for Linden, a café with no website" />
      <Text color="secondary">
        Linden is a sample café, not a filmed owner. Until sandbox keys are connected, money movement is labelled
        Replay. Prices stay in Awning. PayPal product records do not hold them. Mandates follow the AP2 shape and are
        not a certified implementation.
      </Text>
    </Stack>
  );
}
