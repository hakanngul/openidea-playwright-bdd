Feature: Shop basket

  Scenario: Adding an apple
    Given I open the shop
    When I add "apple" to the basket
    Then the basket shows 1 items

  Scenario: Removing the apples
    Given I have 3 apples in my basket
    When I remove the apple from the basket
    And I leave the basket open

  Scenario: Breaking the basket
    Given I open the shop
    Then the basket is broken
